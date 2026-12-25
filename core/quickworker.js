'use strict';
// Quick transition preview, in a worker thread (the app's window stays responsive): made from the
// clips' preview videos (already graded and tone-mapped, small), not from the full-resolution clips.
// workerData: { ffmpeg, out, fps, width, trans: { type, dur } | null, sides: [A, B], tags: [...] }
//   side: { file (preview video), times (seconds of each frame in it), rot, frames: [{ f, d, b: [x, y, w, h] }] }
//     f: frame, d: seconds it is shown (slow motion), b: the part of the turned picture shown (0..1),
//     as the editor shows it (crop, zoom over time)
// The clips are joined like the export joins them: crossfade = the last `dur` seconds of A over the
// first `dur` of B; fade through black = A fades out over dur/2, then B fades in over dur/2.
// Not in it: blur boxes and sound (the exact preview has them).
const { workerData, parentPort } = require('worker_threads');
const { spawn } = require('child_process');

const run = (cmd, args, { input, onData } = {}) => new Promise((resolve, reject) => {
  const ch = spawn(cmd, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
  let err = '';
  ch.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
  if (onData) ch.stdout.on('data', onData); else ch.stdout.resume();
  ch.on('error', reject);
  ch.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} failed (${code}): ${err.trim().split('\n').slice(-3).join(' ')}`))));
  if (input) input(ch.stdin);
});

// the frames f0..f1 of a side's preview video, turned, at most `maxW` wide, rgb24
async function decode(side, f0, f1, maxW) {
  const t0 = side.times[f0], t1 = side.times[f1], eps = 0.0005;
  const turn = { 90: 'transpose=1', 180: 'hflip,vflip', 270: 'transpose=2' }[side.rot] || null;
  const vf = [`select='between(t\\,${(t0 - eps).toFixed(6)}\\,${(t1 + eps).toFixed(6)})'`];
  if (turn) vf.push(turn);
  vf.push(`scale='min(${maxW},iw)':-2:flags=area:in_color_matrix=bt709:in_range=tv`, 'format=rgb24');
  // the size after turning and scaling
  const sw = side.rot % 180 ? side.h : side.w, sh = side.rot % 180 ? side.w : side.h;
  const W = Math.min(maxW, sw), H = Math.round((W * sh) / sw / 2) * 2 || 2;
  const fb = W * H * 3, frames = [];
  let cur = null, fill = 0;
  const seek = Math.max(0, t0 - 1);
  await run(workerData.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', ...(seek > 0 ? ['-ss', seek.toFixed(6)] : []), '-copyts', '-i', side.file, '-an', '-sn',
    '-vf', vf.join(','), '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], {
    onData: (chunk) => {
      let off = 0;
      while (off < chunk.length) {
        if (!cur) { cur = Buffer.alloc(fb); fill = 0; }
        const k = Math.min(fb - fill, chunk.length - off);
        chunk.copy(cur, fill, off, off + k); fill += k; off += k;
        if (fill === fb) { frames.push(cur); cur = null; }
      }
    },
  });
  return { W, H, frames, f0 };
}

// part b of a decoded frame, scaled (bilinear) into the rect (rx, ry, rw, rh) of an OW x OH picture
function place(src, b, out, OW, rx, ry, rw, rh) {
  const { W, H } = src.dims, s = src.buf;
  const sx0 = b[0] * W, sy0 = b[1] * H, kx = (b[2] * W) / rw, ky = (b[3] * H) / rh;
  for (let y = 0; y < rh; y++) {
    let fy = sy0 + (y + 0.5) * ky - 0.5; if (fy < 0) fy = 0; if (fy > H - 1) fy = H - 1;
    const y0 = fy | 0, y1 = Math.min(H - 1, y0 + 1), wy = fy - y0;
    let o = ((ry + y) * OW + rx) * 3;
    for (let x = 0; x < rw; x++, o += 3) {
      let fx = sx0 + (x + 0.5) * kx - 0.5; if (fx < 0) fx = 0; if (fx > W - 1) fx = W - 1;
      const x0 = fx | 0, x1 = Math.min(W - 1, x0 + 1), wx = fx - x0;
      const a = (y0 * W + x0) * 3, bb = (y0 * W + x1) * 3, c = (y1 * W + x0) * 3, d = (y1 * W + x1) * 3;
      for (let ch = 0; ch < 3; ch++) {
        const top = s[a + ch] + (s[bb + ch] - s[a + ch]) * wx, bot = s[c + ch] + (s[d + ch] - s[c + ch]) * wx;
        out[o + ch] = top + (bot - top) * wy + 0.5;
      }
    }
  }
}

(async () => {
  const { sides, trans, fps, width, out, tags } = workerData;
  const t0 = Date.now();
  // decode what each side needs (frames come one per entry of `times`, in order)
  const dec = [];
  for (const s of sides) {
    const fs = s.frames.map((x) => x.f), f0 = Math.min(...fs), f1 = Math.max(...fs);
    const d = await decode(s, f0, f1, 960);
    if (!d.frames.length) throw new Error('no frames decoded from the preview video');
    dec.push(d);
  }
  const tDec = Date.now() - t0;
  // the output picture: the first clip's shape (as shown), `width` wide
  const b0 = sides[0].frames[0].b;
  const ar = (b0[2] * dec[0].W) / (b0[3] * dec[0].H);
  const OW = Math.round(width / 2) * 2, OH = Math.max(2, Math.round(OW / ar / 2) * 2);
  // each side on a steady clock: the entry shown at each 1/fps tick
  const ticks = (s) => {
    const seq = []; let t = 0, next = 0;
    for (const e of s.frames) { const end = t + e.d; while (next < end - 1e-9) { seq.push(e); next += 1 / fps; } t = end; }
    return seq;
  };
  const A = ticks(sides[0]), B = ticks(sides[1]);
  const pic = (k, e) => {
    const d = dec[k], i = Math.max(0, Math.min(d.frames.length - 1, e.f - d.f0));
    const o = Buffer.alloc(OW * OH * 3);
    // fitted into the output picture (bars where the shape differs)
    const ear = (e.b[2] * d.W) / (e.b[3] * d.H);
    let rw = OW, rh = Math.round(OW / ear); if (rh > OH) { rh = OH; rw = Math.round(OH * ear); }
    place({ buf: d.frames[i], dims: d }, e.b, o, OW, (OW - rw) >> 1, (OH - rh) >> 1, rw, rh);
    return o;
  };
  const mix = (p, q, w) => { const o = Buffer.alloc(p.length); for (let i = 0; i < p.length; i++) o[i] = p[i] + (q[i] - p[i]) * w + 0.5; return o; };
  const dim = (p, w) => { const o = Buffer.alloc(p.length); for (let i = 0; i < p.length; i++) o[i] = p[i] * w + 0.5; return o; };
  const ease = (x) => x; // the export's fades are linear
  const frames = []; // [{ a, b, k, kind }]
  const type = trans ? trans.type : 'none';
  let band = [A.length / fps, A.length / fps];
  if (type === 'cross') {
    const K = Math.max(1, Math.min(Math.round(trans.dur * fps), A.length - 1, B.length - 1));
    for (let i = 0; i < A.length - K; i++) frames.push(() => pic(0, A[i]));
    for (let i = 0; i < K; i++) frames.push(() => mix(pic(0, A[A.length - K + i]), pic(1, B[i]), ease((i + 1) / (K + 1))));
    for (let i = K; i < B.length; i++) frames.push(() => pic(1, B[i]));
    band = [(A.length - K) / fps, A.length / fps];
  } else if (type === 'black') {
    const h = Math.max(1, Math.round((trans.dur / 2) * fps));
    const ha = Math.min(h, A.length), hb = Math.min(h, B.length);
    for (let i = 0; i < A.length; i++) { const k = i - (A.length - ha); frames.push(k >= 0 ? () => dim(pic(0, A[i]), 1 - (k + 1) / ha) : () => pic(0, A[i])); }
    for (let i = 0; i < B.length; i++) frames.push(i < hb ? () => dim(pic(1, B[i]), (i + 1) / (hb + 1)) : () => pic(1, B[i]));
    band = [(A.length - ha) / fps, (A.length + hb) / fps];
  } else {
    for (const e of A) frames.push(() => pic(0, e));
    for (const e of B) frames.push(() => pic(1, e));
  }
  // encode (one frame made at a time, written as the encoder takes it)
  await run(workerData.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${OW}x${OH}`, '-r', String(fps), '-i', '-',
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-g', '15', '-bf', '0',
    ...tags, '-movflags', '+faststart', out], {
    input: async (stdin) => {
      try {
        for (let i = 0; i < frames.length; i++) {
          if (!stdin.write(frames[i]())) await new Promise((r) => stdin.once('drain', r));
          if (i % 15 === 0) parentPort.postMessage({ progress: (i + 1) / frames.length });
        }
      } catch (e) { /* encoder gone: its error is reported */ }
      stdin.end();
    },
  });
  parentPort.postMessage({ done: true, secs: frames.length / fps, band, size: [OW, OH], ms: Date.now() - t0, decodeMs: tDec });
})().catch((e) => parentPort.postMessage({ error: String(e && e.message || e) }));
