'use strict';
// Renders the blur mask (white = blur) for a list of source frames of a clip,
// one mask frame per listed frame (a frame may be listed more than once), as a
// small lossless FFV1 video.
const proc = require('./proc');
const log = require('./log');
const tl = require('./timeline');

function maskSize(dispW, dispH) {
  const L = 640;
  const s = Math.min(1, L / Math.max(dispW, dispH));
  const ev = (n) => Math.max(2, Math.round(n / 2) * 2);
  return { w: ev(dispW * s), h: ev(dispH * s) };
}

// Draws an anti-aliased filled rectangle (normalised coords) into buf.
function fillRect(buf, W, H, b) {
  const x0 = b.x * W, y0 = b.y * H, x1 = (b.x + b.w) * W, y1 = (b.y + b.h) * H;
  const ix0 = Math.max(0, Math.floor(x0)), iy0 = Math.max(0, Math.floor(y0));
  const ix1 = Math.min(W - 1, Math.ceil(x1) - 1), iy1 = Math.min(H - 1, Math.ceil(y1) - 1);
  for (let y = iy0; y <= iy1; y++) {
    const cy = Math.min(y + 1, y1) - Math.max(y, y0);
    if (cy <= 0) continue;
    const o = y * W;
    for (let x = ix0; x <= ix1; x++) {
      const cx = Math.min(x + 1, x1) - Math.max(x, x0);
      if (cx <= 0) continue;
      const v = Math.round(255 * cx * cy);
      if (v > buf[o + x]) buf[o + x] = v;
    }
  }
}

// Draws an anti-aliased filled polygon (normalised points) into buf: 4 sample
// rows per pixel row, exact horizontal coverage per span.
function fillPoly(buf, W, H, pts) {
  const P = pts.map(([x, y]) => [x * W, y * H]);
  const SUB = 4;
  let y0 = Infinity, y1 = -Infinity;
  for (const [, y] of P) { y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const iy0 = Math.max(0, Math.floor(y0)), iy1 = Math.min(H - 1, Math.ceil(y1));
  const cov = new Float32Array(W + 2);
  for (let py = iy0; py <= iy1; py++) {
    cov.fill(0);
    let anyRow = false;
    for (let sub = 0; sub < SUB; sub++) {
      const sy = py + (sub + 0.5) / SUB;
      const xs = [];
      for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
        const [xi, yi] = P[i], [xj, yj] = P[j];
        if ((yi > sy) !== (yj > sy)) xs.push(xi + ((sy - yi) * (xj - xi)) / (yj - yi));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const a = Math.max(0, xs[k]), b = Math.min(W, xs[k + 1]);
        if (b <= a) continue;
        anyRow = true;
        const ia = Math.floor(a), ib = Math.floor(b);
        if (ia === ib) { cov[ia] += (b - a) / SUB; continue; }
        cov[ia] += (ia + 1 - a) / SUB;
        for (let x = ia + 1; x < ib; x++) cov[x] += 1 / SUB;
        if (ib < W) cov[ib] += (b - ib) / SUB;
      }
    }
    if (!anyRow) continue;
    const o = py * W;
    for (let x = 0; x < W; x++) {
      if (!cov[x]) continue;
      const v = Math.round(255 * Math.min(1, cov[x]));
      if (v > buf[o + x]) buf[o + x] = v;
    }
  }
}

// Returns number of kept frames that have at least one box.
function hasAnyBox(tracks, keep) {
  for (const t of tracks) {
    const r = tl.trackRange(t);
    if (!r) continue;
    for (const [a, b] of keep) if (r[0] <= b && r[1] >= a) return true;
  }
  return false;
}

async function renderMask(paths, clip, tracks, frameList, padPct, outFile, onProgress) {
  const { w, h } = maskSize(clip.dispW, clip.dispH);
  const prepared = tracks.map((t) => ({ t, frames: tl.sortedKeyFrames(t) })).filter((p) => p.frames.length);
  const total = frameList.length;
  const { child, done } = proc.start(paths.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-v', 'error',
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${w}x${h}`, '-framerate', '25', '-i', '-',
    '-c:v', 'ffv1', '-level', '3', '-g', '1', outFile], { stdin: 'pipe', stdout: 'ignore' });
  const stdin = child.stdin;
  stdin.on('error', () => { /* reported through the exit code */ });
  const write = (b) => new Promise((resolve) => { if (!stdin.write(b)) stdin.once('drain', resolve); else resolve(); });
  let n = 0, boxed = 0;
  let last = null, lastBuf = null;
  for (const f of frameList) {
    proc.checkCancel();
    if (f !== last) {
      lastBuf = Buffer.alloc(w * h);
      let any = false;
      for (const p of prepared) {
        const box = tl.boxAt(p.t, f, p.frames);
        if (box) {
          const pb = tl.padBox(box, padPct);
          if (pb.pts) fillPoly(lastBuf, w, h, pb.pts); else fillRect(lastBuf, w, h, pb);
          any = true;
        }
      }
      lastBuf.any = any;
      last = f;
    }
    if (lastBuf.any) boxed++;
    await write(lastBuf);
    n++;
    if (onProgress && n % 50 === 0) onProgress(n / total);
  }
  stdin.end();
  await done;
  log.file(`Blur mask written: ${outFile} (${w}x${h}, ${n} frames, ${boxed} with something blurred)`);
  return { file: outFile, w, h, frames: n, boxed };
}

module.exports = { renderMask, hasAnyBox, maskSize, fillRect, fillPoly };
