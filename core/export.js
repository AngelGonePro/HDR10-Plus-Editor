'use strict';
// Export: blur + cut + join, GPU encode, HDR10+ re-attached, exact phone
// timestamps kept, then verified.
const fs = require('fs');
const path = require('path');
const proc = require('./proc');
const log = require('./log');
const tl = require('./timeline');
const mask = require('./mask');
const h10 = require('./hdr10plus');
const h10m = require('./h10measure');
const dovi = require('./dovi');
const measure = require('./measure');
const probe = require('./probe');
const { withHwFallback } = require('./proxy');
const os = require('os');
const { Worker } = require('worker_threads');

const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const evenDown = (n) => Math.max(0, Math.floor(n / 2) * 2);

// A clip filmed sideways can be turned: rot = 0, 90, 180 or 270 degrees clockwise.
const normRot = (r) => ((Math.round((Number(r) || 0) / 90) * 90) % 360 + 360) % 360;
// Picture size after cropping (crop = pixels from tl.cropPx, or null) and turning.
function turnedSize(clip, rot, crop = null) {
  const w = crop ? crop.w : clip.dispW, h = crop ? crop.h : clip.dispH;
  return normRot(rot) % 180 ? { w: h, h: w } : { w, h };
}
// ffmpeg filters that turn the picture
function rotFilter(rot) {
  return { 90: 'transpose=clock', 180: 'hflip,vflip', 270: 'transpose=cclock' }[normRot(rot)] || '';
}

// outHeight = the chosen resolution (short edge, e.g. 2160 for 4K); 0 = keep.
// A smaller clip is scaled up to it, a bigger one down.
function outDims(clip, outHeight, rot = 0, crop = null) {
  const t = turnedSize(clip, rot, crop);
  const short = Math.min(t.w, t.h);
  const H = Number(outHeight) || 0;
  if (H > 0 && short !== H) {
    const s = H / short;
    return { w: even(t.w * s), h: even(t.h * s) };
  }
  return { w: t.w, h: t.h };
}
// Size of a picture w x h scaled to fit inside W x H (same shape, even numbers).
function fitInto(t, W, H) {
  const s = Math.min(W / t.w, H / t.h);
  return { w: Math.min(W, even(t.w * s)), h: Math.min(H, even(t.h * s)) };
}

const PRIM = { bt2020: 'bt2020', bt709: 'bt709', smpte170m: 'smpte170m', bt470bg: 'bt470bg', smpte240m: 'smpte240m' };
const TRC = { smpte2084: 'smpte2084', 'arib-std-b67': 'arib-std-b67', bt709: 'bt709', 'bt2020-10': 'bt2020-10', smpte170m: 'smpte170m' };
const MAT = { bt2020nc: 'bt2020nc', bt709: 'bt709', smpte170m: 'smpte170m', bt470bg: 'bt470bg' };
// Matroska / H.273 code points for mkvmerge colour flags
const H273_PRIM = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9 };
const H273_TRC = { bt709: 1, smpte170m: 6, 'bt2020-10': 14, smpte2084: 16, 'arib-std-b67': 18 };
const H273_MAT = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020nc: 9 };

function colorFlags(clip) {
  return {
    prim: PRIM[clip.colorPrimaries], trc: TRC[clip.colorTransfer], mat: MAT[clip.colorSpace],
  };
}

function selectExpr(keep) {
  return keep.map(([a, b]) => (a === b ? `eq(n,${a})` : `between(n,${a},${b})`)).join('+');
}

// One source clip's frames -> blurred, scaled stream labelled `label`.
// inIdx/maskIdx are ffmpeg input numbers; frames are re-numbered 0,1,2... so
// the blur mask (one mask frame per kept frame) lines up exactly.
// The blur is done on the clip's own picture; then the crop (crop = pixels of
// the clip's own picture, or null), then turning (rot).
// A clip of another size is scaled to fit the output (Lanczos), and a clip of
// another shape gets black bars (fitW x fitH = the picture inside outW x outH).
// `pick` replaces the plain frame selection when the video gets one fixed frame
// rate (it drops / repeats frames; see cfrPick).
// raw = true: only the blur, crop and turning (the picture at its own size, for the zoom step, which scales it)
// deband: the cleanup of a compressed 8-bit source (see cleanupFilter), applied first, so the smoothed picture
// is what gets cropped, scaled and encoded
function buildChain({ inIdx, maskIdx, keep, pick, blurStrength, blurStyle, srcW, srcH, outW, outH, fitW, fitH, tenBit, label, rot = 0, crop = null, raw = false, deband = '' }) {
  const pf = tenBit ? 'yuv420p10le' : 'yuv420p';
  const parts = [];
  const t = `c${inIdx}`;
  // deband: '' | a filter string | { blocks, post } from cleanupFilter (blocks: the flat-block graph, on the
  // decoded 8-bit picture at its own size so the codec's block grid lines up; post: filters after the bit-depth change)
  const db = deband && typeof deband === 'object' ? deband : { blocks: false, post: deband || '' };
  const pre = db.blocks ? `${flatBlockGraph(`fb${label}${inIdx}`, srcW, srcH)},` : '';
  const sel = `${pick || `select='${selectExpr(keep)}',setpts=N/25/TB`},${pre}format=${pf}${db.post ? `,${db.post}` : ''}`;
  const cw = crop ? crop.w : srcW, ch = crop ? crop.h : srcH;
  const turned = normRot(rot) % 180 ? { w: ch, h: cw } : { w: cw, h: ch };
  const fw = fitW || outW, fh = fitH || outH;
  const scale = raw ? (crop ? `,crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}:exact=1` : '') + (rotFilter(rot) ? `,${rotFilter(rot)}` : '') : (crop ? `,crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}:exact=1` : '') +
    (rotFilter(rot) ? `,${rotFilter(rot)}` : '') +
    (fw !== turned.w || fh !== turned.h ? `,scale=${fw}:${fh}:flags=lanczos` : '') +
    (fw !== outW || fh !== outH ? `,pad=${outW}:${outH}:${evenDown((outW - fw) / 2)}:${evenDown((outH - fh) / 2)}:color=black` : '') +
    // square pixels: rounding the scaled size would otherwise leave an odd pixel aspect (e.g. 73960:73953)
    (crop || fw !== turned.w || fh !== turned.h ? ',setsar=1' : '');
  if (maskIdx !== null && maskIdx !== undefined) {
    const F = Math.max(2, Number(blurStrength) || 24);
    const up = blurStyle === 'pixelate' ? 'neighbor' : 'bicubic';
    const apf = tenBit ? 'yuva420p10le' : 'yuva420p';
    const mpf = tenBit ? 'gray10le' : 'gray';
    parts.push(`[${inIdx}:v]${sel},split=2[${t}base][${t}b]`);
    // pixel-format changes are done at the small size, before upscaling (faster)
    parts.push(`[${t}b]scale=w='max(2,trunc(iw/${F}/2)*2)':h='max(2,trunc(ih/${F}/2)*2)':flags=area,` +
      `format=${apf},scale=${srcW}:${srcH}:flags=${up}[${t}bl]`);
    parts.push(`[${maskIdx}:v]setpts=N/25/TB,format=${mpf},scale=${srcW}:${srcH}:flags=bilinear[${t}m]`);
    parts.push(`[${t}bl][${t}m]alphamerge[${t}bla]`);
    parts.push(`[${t}base][${t}bla]overlay=format=${tenBit ? 'yuv420p10' : 'yuv420'}:eof_action=pass${scale}[${label}]`);
  } else {
    parts.push(`[${inIdx}:v]${sel}${scale}[${label}]`);
  }
  return parts;
}

// ---------------------------------------------------------------- zoom over time
// The zoom box (0..1 of the cropped, turned picture) of each output frame, from the source frame it shows
function zoomBoxes(c, frames) {
  const zs = Array.isArray(c.zooms) ? c.zooms : [];
  if (!zs.length) return null;
  const boxes = frames.map((f) => tl.zoomAt(zs, f, c.info.avgFps, c.info.nFrames));
  return boxes.some(Boolean) ? boxes : null;
}
// ffmpeg (blur, crop, turn; raw frames out) -> zoom threads -> `sink` (a writable stream: the next ffmpeg's stdin).
// Each frame is cut to its box and enlarged to fitW x fitH with sub-pixel precision (Lanczos-3), with black bars
// to outW x outH. 10-bit stays 10-bit (ffmpeg's own per-frame zoom filters are 8-bit only).
async function zoomFeed(paths, { args, rawW, rawH, boxes, fitW, fitH, outW, outH, tenBit, sink, onFrame }) {
  const bpe = tenBit ? 2 : 1, frameBytes = rawW * rawH * 3 / 2 * bpe;
  const n = Math.max(1, Math.min(8, (os.cpus() || []).length - 1));
  const workers = Array.from({ length: n }, () => new Worker(path.join(__dirname, 'zoomworker.js')));
  const px = evenDown((outW - fitW) / 2), py = evenDown((outH - fitH) / 2);
  const ff = proc.start(paths.ffmpeg, args, { stdout: 'pipe' });
  let failed = null;
  const results = new Map(), waiters = new Map();
  let nextIn = 0, nextOut = 0, inflight = 0, rr = 0;
  const fail = (e) => { if (!failed) { failed = e; try { ff.child.kill('SIGKILL'); } catch (_) { /* gone */ } } };
  workers.forEach((w) => w.on('message', (m) => {
    inflight--;
    if (m.error) { fail(new Error(`Zoom: ${m.error}`)); return; }
    results.set(m.id, Buffer.from(m.buf.buffer, m.buf.byteOffset, m.buf.byteLength));
    if (waiters.has(m.id)) { waiters.get(m.id)(); waiters.delete(m.id); }
    if (inflight < n * 2) ff.child.stdout.resume();
  }));
  workers.forEach((w) => w.on('error', (e) => fail(e)));
  const writeOut = async () => {
    // in order; waits for the sink when it is full
    while (results.has(nextOut)) {
      const b = results.get(nextOut); results.delete(nextOut); nextOut++;
      if (!sink.write(b)) await new Promise((r) => sink.once('drain', r));
      if (onFrame) onFrame(nextOut);
    }
  };
  // Each decoded frame is copied once, piece by piece as ffmpeg sends it, into its own buffer, which is then
  // handed to a thread. (Gluing every ~64 KB piece onto the bytes received so far copied gigabytes per 4K frame
  // on the app's main process: slow, and Windows showed the app as "Not responding".)
  let writing = Promise.resolve(), frameBuf = null, frameU8 = null, fill = 0;
  const dispatch = (ab) => {
    const k = nextIn++;
    const b = boxes[k] || null;
    const box = b ? { x: b.x * rawW, y: b.y * rawH, w: b.w * rawW, h: b.h * rawH } : { x: 0, y: 0, w: rawW, h: rawH };
    inflight++;
    workers[rr++ % n].postMessage({ id: k, buf: new (tenBit ? Uint16Array : Uint8Array)(ab), W: rawW, H: rawH, bits: tenBit ? 10 : 8, box, fw: fitW, fh: fitH, ow: outW, oh: outH, px, py }, [ab]);
    waiters.set(k, () => { writing = writing.then(writeOut).catch(fail); });
    if (inflight >= n * 2) ff.child.stdout.pause();
  };
  ff.child.stdout.on('data', (chunk) => {
    let off = 0;
    while (off < chunk.length) {
      if (!frameBuf) { frameBuf = new ArrayBuffer(frameBytes); frameU8 = new Uint8Array(frameBuf); fill = 0; }
      const take = Math.min(frameBytes - fill, chunk.length - off);
      frameU8.set(chunk.subarray(off, off + take), fill);
      fill += take; off += take;
      if (fill === frameBytes) { const ab = frameBuf; frameBuf = null; frameU8 = null; dispatch(ab); }
    }
  });
  sink.on('error', (e) => fail(e));
  try {
    await ff.done;
    while (!failed && (inflight > 0 || results.size)) { await new Promise((r) => setTimeout(r, 20)); await writing; }
    await writing;
    if (failed) throw failed;
    if (nextOut !== nextIn) throw new Error(`Zoom: ${nextOut} of ${nextIn} frames written`);
    if (fill) log.warn(`Zoom: ${fill} bytes left over after the last whole frame`);
  } catch (e) { throw failed || e; } finally {
    workers.forEach((w) => w.terminate());
    try { sink.end(); } catch (_) { /* closed */ }
  }
  return nextOut;
}
// the ffmpeg input arguments for frames coming from the zoom step (stdin)
function rawInArgs(w, h, tenBit) { return ['-f', 'rawvideo', '-pix_fmt', tenBit ? 'yuv420p10le' : 'yuv420p', '-s', `${w}x${h}`, '-r', '25', '-i', '-']; }

// Deband (setting DEBAND): compressed 8-bit sources (Blu-ray, web video) often have flat blocks and steps in dark,
// smooth areas (a near-black suit, a night sky), which show once the picture is brightened or scaled up. ffmpeg's
// deband (the f3kdb method) smooths them into the gradient they stand for, in flat areas only (edges and texture,
// such as halftone dots, are left), with fine dither. off (default): the source as it is. A compression block and
// a faint drawn line (e.g. the hatching on a dark roof in Spider-Verse, about 1 code value against the blocks' 2)
// can't be told apart: any cleanup that removes the blocks also removes such lines, so it is opt-in. auto = mild for
// 8-bit clips (not HDR or RAW clips, which have none); mild; strong (smoother, softens fine patterns more).
const DEBAND = {
  mild: 'deband=1thr=0.015:2thr=0.015:3thr=0.015:range=16:blur=1',
  strong: 'deband=1thr=0.025:2thr=0.025:3thr=0.025:range=20:blur=1',
};
function debandFilter(info, mode) {
  const m = String(mode || 'off').toLowerCase();
  if (m === 'off') return '';
  if (m === 'mild' || m === 'strong') return DEBAND[m];
  return info.bitDepth > 8 || info.rawDeveloped ? '' : DEBAND.mild;
}

// Block cleanup (setting CLEANUP, default auto = 8-bit clips): removes the compression blocks of a compressed
// 8-bit source without touching faint drawn detail.
// What tells them apart: a block the codec flattened (all its detail thrown away, only its average left) is
// perfectly flat inside, with a step at its edges, while real detail, however faint (a one-code-value hatching,
// a fence, grain), always leaves some variation inside its block. Measured on Spider-Verse: on a near-black suit
// 41% of the 8x8 blocks are perfectly flat; on a faint fence 1.5% are.
// So, for every 8x8 block of the luma (4x4 of the chroma, the same area), on the decoded picture itself so the grid
// lines up:
//   - flat: no pixel differs from the block's average by a code value or more (range 0 or 1)
//   - not at an edge: the averages of the block and its 8 neighbours differ by at most 12 code values (so a hard
//     edge next to a flat block isn't smeared into it)
//   - such a block is replaced by the smooth surface through the block averages (bilinear between the block
//     centres, at 16-bit precision): the gradient the blocks stood for. Every other block is left exactly as is.
// After the bit-depth change, a light deblock on the 8- and 16-pixel grid smooths the steps between textured blocks
// (only where both sides are nearly flat; diagonal and fine lines stay).
// Tested on Spider-Verse: the blocks on the suit at 1:36 smoothed, the fence and roof hatching at 0:23 unchanged
// (a deband and a temporal denoise were tried before and both removed that hatching).
const GRID_DEBLOCK = 'deblock=filter=strong:block=8:alpha=0.12:beta=0.07:gamma=0.07:delta=0.07,'
  + 'deblock=filter=strong:block=16:alpha=0.12:beta=0.07:gamma=0.07:delta=0.07';
// pfx: a label prefix unique in the graph; w x h: the decoded picture's size. Input: 8-bit 4:2:0; output yuv420p16le.
function flatBlockGraph(pfx, w, h) {
  const DEV = 257, NB = 12 * 257; // one code value; 12 code values (in 16-bit)
  const plane = (n, input, pw, ph, B) => {
    const W = Math.ceil(pw / B) * B, H = Math.ceil(ph / B) * B, bw = W / B, bh = H / B, q = `${pfx}${n}`, cut = W !== pw || H !== ph;
    const pad = cut ? `,pad=${W}:${H}:0:0,fillborders=right=${W - pw}:bottom=${H - ph}:mode=smear` : '';
    return [
      `[${input}]format=gray16le${pad},split=3[${q}o][${q}a][${q}b]`,
      `[${q}a]scale=${bw}:${bh}:flags=area,split=3[${q}d0][${q}d1][${q}d2]`, // block averages
      `[${q}d0]scale=${W}:${H}:flags=neighbor[${q}dn]`,
      // flat: no pixel a code value or more from its block's average
      `[${q}b][${q}dn]blend=all_mode=difference,lut=c0='if(gte(val,${DEV}),65535,0)',scale=${bw}:${bh}:flags=area,lut=c0='if(eq(val,0),65535,0)'[${q}f]`,
      `[${q}d1]split[${q}x][${q}y]`, `[${q}x]dilation[${q}mx]`, `[${q}y]erosion[${q}mn]`,
      `[${q}mx][${q}mn]blend=all_mode=difference,lut=c0='if(lte(val,${NB}),65535,0)'[${q}s]`, // not at an edge
      `[${q}f][${q}s]blend=all_mode=darken,scale=${W}:${H}:flags=neighbor[${q}m]`,
      `[${q}d2]scale=${W}:${H}:flags=bilinear[${q}i]`, // the smooth surface through the averages
      `[${q}o][${q}i][${q}m]maskedmerge${cut ? `,crop=${pw}:${ph}:0:0` : ''}[${q}r]`,
    ];
  };
  const cw = Math.ceil(w / 2), ch = Math.ceil(h / 2);
  return [`format=yuv420p,extractplanes=y+u+v[${pfx}Y][${pfx}U][${pfx}V]`,
    ...plane('y', `${pfx}Y`, w, h, 8), ...plane('u', `${pfx}U`, cw, ch, 4), ...plane('v', `${pfx}V`, cw, ch, 4),
    `[${pfx}yr][${pfx}ur][${pfx}vr]mergeplanes=map0s=0:map0p=0:map1s=1:map1p=0:map2s=2:map2p=0:format=yuv420p16le`].join(';');
}
// '' or { blocks, post } for buildChain
function cleanupFilter(info, s) {
  const m = String(s.cleanup || 'auto').toLowerCase();
  const eight = !(info.bitDepth > 8) && !info.rawDeveloped;
  const blocks = m === 'on' || (m === 'auto' && eight);
  const post = [blocks ? GRID_DEBLOCK : '', debandFilter(info, s.deband)].filter(Boolean).join(',');
  return blocks || post ? { blocks, post } : '';
}
function cleanupDesc(c) {
  return !c ? '' : [c.blocks ? 'flat compression blocks smoothed (detail kept), grid deblock' : '', c.post && !c.blocks ? c.post : ''].filter(Boolean).join('; ');
}

function finish(label, { rate, tenBit, extra = '' }) {
  const pf = tenBit ? 'yuv420p10le' : 'yuv420p';
  return `[${label}]${extra}format=${pf},settb=expr=${rate[1]}/${rate[0]},setpts=N[out]`;
}

// A clip's own part: blur, optional fade from/to black at its ends.
function buildGraph({ keep, pick, useMask, blurStrength, blurStyle, srcW, srcH, outW, outH, fitW, fitH, rate, tenBit, fadeIn = 0, fadeOut = 0, count = 0, rot = 0, crop = null, deband = '' }) {
  const parts = buildChain({ inIdx: 0, maskIdx: useMask ? 1 : null, keep, pick, blurStrength, blurStyle, srcW, srcH, outW, outH, fitW, fitH, tenBit, label: 'v', rot, crop, deband });
  let extra = '';
  if (fadeIn > 0) extra += `fade=t=in:start_frame=0:nb_frames=${fadeIn},`;
  if (fadeOut > 0) extra += `fade=t=out:start_frame=${count - fadeOut}:nb_frames=${fadeOut},`;
  parts.push(finish('v', { rate, tenBit, extra }));
  return parts.join(';');
}

// Crossfade part: the last K frames of A dissolve into the first K frames of B.
// Frame i shows (1 - i/K) of A and i/K of B.
function buildCrossGraph({ a, b, K, blurStrength, blurStyle, outW, outH, rate, tenBit }) {
  const parts = [
    ...buildChain({ ...a, blurStrength, blurStyle, outW, outH, tenBit, label: 'xa' }),
    ...buildChain({ ...b, blurStrength, blurStyle, outW, outH, tenBit, label: 'xb' }),
    // both streams are exactly 25 "fps" after re-numbering; fps= only sets the
    // rate xfade checks (with a 1/25 time base it keeps every frame, incl. the last)
    '[xa]settb=1/25,setpts=N,fps=25[xa2]', '[xb]settb=1/25,setpts=N,fps=25[xb2]',
    `[xa2][xb2]xfade=transition=fade:duration=${(K / 25).toFixed(6)}:offset=0[xx]`,
    finish('xx', { rate, tenBit }),
  ];
  return parts.join(';');
}

function nvenccArgs(clip, s, outFile, kbps, tenBit) {
  const c = colorFlags(clip);
  const a = ['--y4m', '-i', '-', '-c', 'hevc', '--profile', tenBit ? 'main10' : 'main',
    '--output-depth', tenBit ? '10' : '8', '-u', s.nvenccPreset || 'quality',
    '--vbr', String(kbps), '--max-bitrate', String(Math.round(kbps * 1.5)),
    '--multipass', '2pass-full', '--lookahead', '32',
    // adaptive quantization, spatial and over time (strength: automatic). Off by default in NVENC, which then
    // gives flat and dark areas (water, sky, shadows, smooth upscaled parts) too few bits: they block
    '--aq', '--aq-temporal'];
  if (c.prim) a.push('--colorprim', c.prim);
  if (c.trc) a.push('--transfer', c.trc);
  if (c.mat) a.push('--colormatrix', c.mat);
  a.push('--colorrange', 'limited');
  if (clip.masterDisplay) a.push('--master-display', clip.masterDisplay);
  if (clip.maxCll) a.push('--max-cll', clip.maxCll);
  a.push('--repeat-headers', '--aud', '-o', outFile);
  return a;
}

function x265Args(clip, kbps, tenBit) {
  const c = colorFlags(clip);
  const p = [];
  if (c.prim) p.push(`colorprim=${c.prim}`);
  if (c.trc) p.push(`transfer=${c.trc}`);
  if (c.mat) p.push(`colormatrix=${c.mat}`);
  p.push('range=limited');
  if (clip.masterDisplay) p.push(`master-display=${clip.masterDisplay}`);
  if (clip.maxCll) p.push(`max-cll=${clip.maxCll}`);
  if (clip.isPQ) p.push('hdr10=1');
  // aq-mode 3: adaptive quantization that also favours dark areas (no blocking in shadows of HDR video)
  p.push('repeat-headers=1', 'aud=1', 'aq-mode=3', `vbv-maxrate=${Math.round(kbps * 1.5)}`, `vbv-bufsize=${Math.round(kbps * 2)}`);
  return ['-c:v', 'libx265', '-preset', 'medium', '-b:v', `${kbps}k`, '-profile:v', tenBit ? 'main10' : 'main',
    '-x265-params', p.join(':')];
}

async function ffmpegHasFilter(paths, name) {
  const r = await proc.capture(paths.ffmpeg, ['-hide_banner', '-filters'], { allowFail: true });
  return new RegExp(`\\s${name}\\s`).test(r.stdout);
}

// One set of HDR10 static metadata for the whole file (the same in every part and in the
// container), so a player never sees it change between clips:
//   - mastering display: the clips' colours (the first that has them); its peak is the
//     highest of the clips', rounded up to a standard monitor peak (1000 / 4000 / 10000
//     nits) like the SDR->HDR converter (a MotionCam RAW master says 300)
//   - MaxCLL / MaxFALL: the highest of the clips'
function staticMeta(infos) {
  const RE = /G\((\d+),(\d+)\)B\((\d+),(\d+)\)R\((\d+),(\d+)\)WP\((\d+),(\d+)\)L\((\d+),(\d+)\)/;
  const mds = infos.map((i) => RE.exec(i.masterDisplay || '')).filter(Boolean);
  let masterDisplay = null;
  if (mds.length) {
    const top = Math.max(...mds.map((m) => Number(m[9]))) / 10000;
    const peak = [1000, 4000, 10000].find((v) => v >= top) || Math.round(top);
    const low = Math.min(...mds.map((m) => Number(m[10])));
    const m = mds[0];
    masterDisplay = `G(${m[1]},${m[2]})B(${m[3]},${m[4]})R(${m[5]},${m[6]})WP(${m[7]},${m[8]})L(${peak * 10000},${low})`;
  }
  const clls = infos.map((i) => /^(\d+),(\d+)$/.exec(i.maxCll || '')).filter(Boolean);
  const maxCll = clls.length ? `${Math.max(...clls.map((c) => Number(c[1])))},${Math.max(...clls.map((c) => Number(c[2])))}` : null;
  return { masterDisplay, maxCll };
}

async function countFrames(paths, file) {
  const r = await proc.capture(paths.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-count_packets',
    '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', file]);
  const m = /\d+/.exec(r.stdout);
  return m ? Number(m[0]) : NaN;
}

async function exportProject(paths, project, settings, outPath, onProgress = () => {}) {
  proc.resetCancel();
  // (a RAW clip's half-size preview master is never exported: clips.ensureFull makes the full-size one first)
  const halfRaw = project.clips.find((c) => c.info && c.info.half);
  if (halfRaw) throw new Error(`${path.basename(halfRaw.info.path)} is the half-size preview of a RAW clip; it must be developed at full size before the export`);
  const stamp0 = new Date().toISOString().replace(/[:.]/g, '-');
  const work = path.join(paths.workDir, `export-${stamp0}`);
  try {
    return await runExport(paths, project, settings, outPath, onProgress, work);
  } catch (e) {
    log.error(`Export stopped: ${e.message}`);
    // a half-written output file is useless and confusing
    if (fs.existsSync(outPath) && !e.keepOutput) {
      try { fs.unlinkSync(outPath); log.file(`Removed incomplete ${outPath}`); } catch (_) { /* ignore */ }
    }
    throw e;
  } finally {
    if (!process.env.HDRCE_KEEP_TEMP) {
      try { fs.rmSync(work, { recursive: true, force: true }); log.file(`Removed temporary folder ${work}`); } catch (_) { /* ignore */ }
    }
  }
}

async function runExport(paths, project, settings, outPath, onProgress, work) {
  const s = settings;
  fs.mkdirSync(work, { recursive: true });
  log.info(`=== Export started -> ${outPath}`);
  log.info(`Settings: ${JSON.stringify(s)}`);
  log.info(`Temporary folder: ${work}`);

  // ---- plan --------------------------------------------------------------
  const plan = [];
  for (const [i, c] of project.clips.entries()) {
    const keep = tl.keepRanges(c.info.nFrames, c.removed);
    if (!keep.length) { log.info(`Clip ${i + 1} (${path.basename(c.info.path)}): everything cut, skipped`); continue; }
    const rot = normRot(c.rot);
    if (rot) log.info(`Clip ${i + 1} (${path.basename(c.info.path)}): turned ${rot === 180 ? 'upside down' : `90° ${rot === 90 ? 'right' : 'left'}`}`);
    const crop = tl.cropPx(c.info.dispW, c.info.dispH, c.crop);
    if (crop) log.info(`Clip ${i + 1} (${path.basename(c.info.path)}): cropped to ${crop.w}x${crop.h} at ${crop.x},${crop.y} of its ${c.info.dispW}x${c.info.dispH} picture`);
    plan.push({ i, c, keep, rot, crop, kept: tl.keptCount(keep) });
  }
  if (!plan.length) throw new Error('Nothing to export: every frame of every clip is cut.');
  // Output size: the biggest clip (after crop and turning), the chosen standard frame (4K = 3840x2160) or a
  // custom size. Every clip is scaled to fit it, with black bars if its shape differs.
  const D = tl.frameSize(plan.map((p) => turnedSize(p.c.info, p.rot, p.crop)), s.outHeight, s.outW, s.outH, !!s.trimBars);
  if (D.trimmed) log.info(`Black bars at the top and bottom removed: frame ${D.h + D.trimmed} -> ${D.h} pixels high (as high as the tallest clip)`);
  log.info(`Output frame ${D.w}x${D.h} (${Number(s.outHeight) === -1 ? 'custom size' : Number(s.outHeight) > 0 ? `${s.outHeight}p` : 'size of the biggest clip'})`);
  for (const p of plan) {
    const t = turnedSize(p.c.info, p.rot, p.crop);
    p.fit = fitInto(t, D.w, D.h);
    p.dims = D;
    const name = path.basename(p.c.info.path);
    if (p.fit.w !== t.w || p.fit.h !== t.h) log.info(`${name}: ${t.w}x${t.h} scaled ${p.fit.w > t.w ? 'up' : 'down'} to ${p.fit.w}x${p.fit.h}`);
    if (p.fit.w !== D.w || p.fit.h !== D.h) log.info(`${name}: different shape than the ${D.w}x${D.h} output, black bars added`);
  }
  const tr = (p) => `${p.c.info.colorTransfer}/${p.c.info.bitDepth}`;
  if (plan.some((p) => tr(p) !== tr(plan[0]))) {
    throw new Error('Clips can only be joined if they are all the same type (all HDR10+/HDR10 or all SDR). ' +
      plan.map((p) => `${path.basename(p.c.info.path)}: ${p.c.info.colorTransfer}, ${p.c.info.bitDepth}-bit`).join(', '));
  }
  // 10-bit (HEVC Main10) also for 8-bit (SDR) sources: the encoder works in finer steps, so dark gradients and
  // fine patterns don't band or block (NVENC in 8-bit does, even at high bitrates); plays wherever HEVC plays.
  // s.tenBit false (EXPORT_10BIT=off) = 8-bit for 8-bit sources, as before.
  const tenBit = s.tenBit === false ? plan[0].c.info.bitDepth > 8 : true;
  if (tenBit && !(plan[0].c.info.bitDepth > 8)) log.info('Encoding in 10-bit (Main10) from an 8-bit source: no banding or blocking in dark gradients');
  // HDR10+ (settings h10Keep, default on, and h10Generate, default off):
  //   h10Keep off: the video is written without HDR10+ (also clips that have it lose it)
  //   h10Generate on: PQ clips without HDR10+ get it, measured scene by scene from their
  //   exported picture (core/h10measure.js), so every frame has HDR10+
  const h10Keep = s.h10Keep !== false;
  const allPq = plan.every((p) => p.c.info.isPQ);
  const withHdr10p = h10Keep ? plan.filter((p) => p.c.info.hasHdr10Plus).length : 0;
  const wantH10 = h10Keep && !!s.h10Generate && allPq;
  if (!h10Keep) log.info('HDR10+: off for this export (the video is written without it)');
  else if (s.h10Generate && !allPq) log.warn('HDR10+ can only be added to PQ (HDR10) clips; these are not all PQ, so none is added');
  else if (wantH10) log.info(`HDR10+: ${withHdr10p ? `kept from ${withHdr10p} clip(s), ` : ''}${plan.length - withHdr10p ? `added to ${plan.length - withHdr10p} clip(s) (measured scene by scene from the picture)` : ''}`);
  else if (withHdr10p && withHdr10p !== plan.length) log.warn(`${plan.length - withHdr10p} of ${plan.length} clips have no HDR10+; those parts are written without it ("Add HDR10+" is off)`);
  // the other clips' HDR10+ shape (profile), for the measured entries (read now: a clip without
  // HDR10+ can come first)
  let h10Ref = null, h10RefTemplate = null;
  if (wantH10 && withHdr10p > 0 && withHdr10p !== plan.length) {
    const rp = plan.find((p) => p.c.info.hasHdr10Plus);
    let src = rp.c.hdr10plusJson;
    if (!src || !fs.existsSync(src)) src = await h10.extract(paths, rp.c.info.path, path.join(work, 'ref_hdr10plus.json'));
    if (src) {
      const j = h10.readJson(src);
      h10Ref = j.SceneInfo[0] || null;
      h10RefTemplate = { JSONInfo: j.JSONInfo, ToolInfo: j.ToolInfo };
      log.info(`HDR10+ entries measured from the picture follow ${path.basename(rp.c.info.path)}'s form: ${h10Ref && h10Ref.BezierCurveData ? `tone curve with ${(h10Ref.BezierCurveData.Anchors || []).length} anchors (a straight one for them)` : 'no tone curve'}`);
    }
  }
  const SM = staticMeta(plan.map((p) => p.c.info));
  log.info(`HDR10 static metadata for the whole file: mastering display ${SM.masterDisplay || 'none'}, MaxCLL/MaxFALL ${SM.maxCll || 'none'}`);

  // ---- Dolby Vision -------------------------------------------------------
  // Kept when every clip has it. With "add Dolby Vision" on, clips without it
  // get it generated (HDR clips only), so the whole video has it.
  const dvSrc = plan.filter((p) => p.c.doviRpu);
  const dv5 = plan.filter((p) => p.c.info.dvProfile === 5);
  if (dv5.length) {
    throw new Error(`Dolby Vision profile 5 can't be edited here (its colours are only correct on a Dolby Vision player): ${dv5.map((p) => path.basename(p.c.info.path)).join(', ')}`);
  }
  const allHdr = plan.every((p) => p.c.info.isPQ || p.c.info.isHLG);
  const dvOut = allHdr && (dvSrc.length === plan.length || (s.dvGenerate && plan.length > 0));
  if (dvOut) {
    log.info(`Dolby Vision: ${dvSrc.length ? `kept from ${dvSrc.length} clip(s)` : ''}${dvSrc.length && dvSrc.length < plan.length ? ', ' : ''}` +
      `${dvSrc.length < plan.length ? `added to ${plan.length - dvSrc.length} clip(s)` : ''}`);
  } else if (dvSrc.length) {
    log.warn(`Only ${dvSrc.length} of ${plan.length} clips have Dolby Vision and "add Dolby Vision" is off: the video is written without Dolby Vision.`);
  } else if (s.dvGenerate && !allHdr) {
    log.info('Dolby Vision: not added (only for HDR clips)');
  }

  // ---- every kept frame, its on-screen time, and the transitions ---------
  for (const p of plan) {
    const info = p.c.info;
    p.speeds = tl.normSpeeds(p.c.speeds);
    p.frames = [];
    for (const [a, b] of p.keep) for (let f = a; f <= b; f++) p.frames.push(f);
    p.dur = p.frames.map((f) => tl.frameDur(info.times, info.lastDur, f) / tl.speedAt(p.speeds, f));
    p.len = p.dur.reduce((x, y) => x + y, 0);
    p.head = 0; p.tail = 0; p.fadeIn = 0; p.fadeOut = 0;
  }

  // ---- one fixed frame rate for the whole video (optional) ---------------
  // Every 1/F s the output shows the source frame that is on screen at that
  // moment (like a camera filming the original playback): a 60 fps clip in a
  // 30 fps video shows every other frame, a slowed frame is shown for as many
  // 1/F steps as it lasts. Each frame's step is
  //   slot = floor(outputTime * F + 0.501)
  // (the nearest step; exactly halfway goes to the later step) and a step shows
  // the last frame whose slot is not after it (exactly what ffmpeg's fps filter
  // does with frames placed on those steps). The sound is not moved, so it is
  // within half a frame step of the picture everywhere.
  const cfr = s.fpsMode === 'lowest'
    ? plan.map((p) => tl.clipRate(p.c.info.nominalFps || p.c.info.avgFps, p.c.info.avgFps)).reduce((m, r) => (r[0] / r[1] < m[0] / m[1] ? r : m))
    : null;
  if (cfr) {
    const [Fn, Fd] = cfr;
    log.info(`Frame rate: the whole video at ${tl.rateLabel(cfr)} fps (the lowest of the clips)`);
    for (const p of plan) {
      const info = p.c.info;
      // pieces = parts with one speed; output time inside a piece is linear in the source time
      const pieces = [];
      let O = 0;
      p.pieceOf = [];
      p.frames.forEach((f, i) => {
        const sp = tl.speedAt(p.speeds, f);
        const prev = pieces[pieces.length - 1];
        if (!prev || f !== p.frames[i - 1] + 1 || sp !== prev.s) pieces.push({ ta: info.times[f], O, s: sp, first: i });
        p.pieceOf.push(pieces.length - 1);
        O += p.dur[i];
      });
      p.pieces = pieces;
      p.slot = p.frames.map((f, i) => {
        const pc = pieces[p.pieceOf[i]];
        return Math.max(0, Math.floor((pc.O + (info.times[f] - pc.ta) / pc.s) * Fn / Fd + 0.501));
      });
      const S = Math.max(p.slot[p.slot.length - 1] + 1, Math.round(p.len * Fn / Fd));
      p.outIdx = [];
      for (let k = 0, i = 0; k < S; k++) {
        while (i + 1 < p.frames.length && p.slot[i + 1] <= k) i++;
        p.outIdx.push(i);
      }
      p.srcFrames = p.frames;
      const used = new Set(p.outIdx).size;
      log.info(`${path.basename(info.path)}: ${p.frames.length} frames (${tl.rateLabel(tl.clipRate(info.nominalFps || info.avgFps, info.avgFps))} fps) -> ${S} frames at ${tl.rateLabel(cfr)} fps` +
        ` (${p.frames.length - used} dropped, ${S - used} repeats for slow motion / gaps)`);
      p.frames = p.outIdx.map((i) => p.srcFrames[i]);
      p.dur = p.frames.map(() => Fd / Fn);
      p.len = S * Fd / Fn;
    }
  }
  // ffmpeg filters that pick the source frames for output steps k0..k1-1 of a clip (fixed frame rate)
  const cfrPick = (p, k0, k1) => {
    const [Fn, Fd] = cfr;
    const info = p.c.info;
    const i0 = p.outIdx[k0], i1 = p.outIdx[k1 - 1];
    const fr = p.srcFrames.slice(i0, i1 + 1);
    // output step of every selected frame, from its own timestamp (T, seconds), piece by piece
    const byPiece = new Map();
    for (let i = i0; i <= i1; i++) {
      const j = p.pieceOf[i];
      const g = byPiece.get(j) || { lo: Infinity, hi: -Infinity };
      const t = info.times[p.srcFrames[i]];
      g.lo = Math.min(g.lo, t); g.hi = Math.max(g.hi, t);
      byPiece.set(j, g);
    }
    const count = k1 - k0;
    // a copy of the last frame, placed after the part, makes fps emit the real last
    // frame too (it never emits the final frame it gets); trim cuts the copy off
    let expr = String(count + 1);
    for (const [j, g] of [...byPiece.entries()].reverse()) {
      const pc = p.pieces[j];
      const e = `max(0,floor((${pc.O.toFixed(9)}+(T-${pc.ta.toFixed(9)})/${pc.s})*${Fn}/${Fd}+0.501)-${k0})`;
      expr = `if(between(T,${(g.lo - 1e-4).toFixed(6)},${(g.hi + 1e-4).toFixed(6)}),${e},${expr})`;
    }
    // the step is worked out on the frame's own exact time, then the time base becomes 1/F
    return `select='${selectExpr(rangesOf(fr))}',tpad=stop_mode=clone:stop=1,setpts='(${expr})*${Fd}/(${Fn}*TB)',settb=expr=${Fd}/${Fn},` +
      `fps=${Fn}/${Fd},trim=end_frame=${count},settb=1/25,setpts=N`;
  };
  // number of frames at the start (dir=1) or end (dir=-1) of a clip that cover `sec` seconds
  const framesFor = (p, sec, dir) => {
    let t = 0, n = 0;
    const L = p.frames.length;
    while (n < L && t < sec - 1e-9) { t += p.dur[dir > 0 ? n : L - 1 - n]; n++; }
    return n;
  };
  const sumDur = (p, from, n) => p.dur.slice(from, from + n).reduce((x, y) => x + y, 0);
  const trans = []; // trans[k]: from plan[k-1] into plan[k]
  for (let k = 1; k < plan.length; k++) {
    const t = plan[k].c.transIn;
    if (!t || !t.type || t.type === 'none' || !(Number(t.dur) > 0)) continue;
    const A = plan[k - 1], B = plan[k], dur = Number(t.dur);
    if (t.type === 'black') {
      A.fadeOut = Math.max(1, Math.min(framesFor(A, dur / 2, -1), A.frames.length - A.fadeIn));
      B.fadeIn = Math.max(1, Math.min(framesFor(B, dur / 2, 1), B.frames.length));
      trans[k] = { type: 'black', dur };
      log.info(`Transition ${k}->${k + 1}: fade through black, ${A.fadeOut} frames out + ${B.fadeIn} frames in`);
    } else if (t.type === 'cross') {
      let K = framesFor(B, dur, 1);
      K = Math.min(K, B.frames.length - 1, A.frames.length - A.head - 1);
      if (K < 2) { log.warn(`Transition ${k}->${k + 1}: clips too short for a crossfade, joined without one`); continue; }
      A.tail = K; B.head = K;
      trans[k] = { type: 'cross', dur, K, dA: sumDur(A, A.frames.length - K, K), dB: sumDur(B, 0, K) };
      log.info(`Transition ${k}->${k + 1}: crossfade over ${K} frames (${trans[k].dB.toFixed(3)} s); no frames are dropped, they overlap`);
    }
  }
  const totalOut = plan.reduce((x, p) => x + p.frames.length, 0) - trans.reduce((x, t) => x + (t && t.type === 'cross' ? t.K : 0), 0);
  log.info(`Output ${D.w}x${D.h}, ${totalOut} frames from ${plan.length} clip(s), encoder=${s.encoder}`);

  let doneFrames = 0;
  const report = (stage, frac) => onProgress({ stage, overall: Math.min(0.97, (doneFrames + frac) / totalOut * 0.95) });

  const videoParts = [];
  const audioParts = [];
  const expectedFp = [];
  const expectedDv = []; // Dolby Vision RPU fingerprint per output frame
  const tsLines = [];
  let lastFrameMs = 0; // how long the very last output frame should be shown
  let tOffset = 0;
  let hasRubberband;
  const anyAudio = plan.some((p) => p.c.info.audio.length);
  const firstAudio = (plan.find((p) => p.c.info.audio.length) || {}).c?.info.audio[0];
  const pushTimes = (durs) => {
    for (const d of durs) { tsLines.push((tOffset * 1000).toFixed(6)); tOffset += d; lastFrameMs = d * 1000; }
  };
  const rangesOf = (fr) => {
    const r = [];
    for (const f of fr) { const l = r[r.length - 1]; if (l && f === l[1] + 1) l[1] = f; else r.push([f, f]); }
    return r;
  };
  // Never more than 0.4 bits per output pixel (4K 30 fps: about 100 Mbit/s) and 400 Mbit/s: a source with an
  // unusual bitrate (a lossless file) must not ask the encoder for gigabits (NVENC rejects it outright)
  const kbpsCap = (p) => Math.round(Math.min(400000, (0.4 * D.w * D.h * (p.c.info.avgFps || 30)) / 1000));
  // Matching the source: a compressed source (a phone recording) gets 25 % more than its own bitrate, since
  // every re-encode loses some quality and the same bitrate comes out a little worse; a developed RAW clip
  // has its own rate already (MCRAW_EXPORT_BPP, see clips.js), used as it is.
  const kbpsFor = (p) => {
    const gen = p.c.info.rawDeveloped ? 1 : 1.25;
    const k = s.bitrateMode === 'fixed'
      ? Math.max(500, Number(s.bitrateKbps) || 40000)
      : Math.max(2000, Math.round((p.c.info.videoBitrate / 1000) * gen * areaFactor((p.fit.w * p.fit.h) / (p.c.info.dispW * p.c.info.dispH))));
    const cap = kbpsCap(p);
    if (k > cap) { log.warn(`${path.basename(p.c.info.path)}: bitrate ${k} kbps limited to ${cap} kbps`); return cap; }
    return k;
  };
  // Bitrate follows the picture size. Scaled down: in proportion to the pixels.
  // Scaled up: by the square root (an upscaled picture has no new detail, so its
  // extra pixels are cheap to encode; 1080p -> 4K gets twice the bitrate, not 4x).
  function areaFactor(r) { return r > 1 ? Math.sqrt(r) : r; }
  const hw = (h) => h; // readability below

  // Encodes one part (filter graph -> HEVC), checks its frame count, adds HDR10+.
  // feed: { w, h, run(stdin, hwArgs) -> Promise }: the frames come from the zoom step instead of `inputs`
  async function encodePart({ tag, inputs, graph, info, kbps, rate, count, entries, template, dvNals, feed = null }) {
    // every part carries the file's one set of static metadata
    if (info.isPQ || info.isHLG) info = { ...info, masterDisplay: SM.masterDisplay || info.masterDisplay, maxCll: SM.maxCll || info.maxCll };
    const hevc = path.join(work, `${tag}.hevc`);
    const onFf = (l) => {
      const m = /frame=\s*(\d+)/.exec(l);
      if (m) report(`${tag}: encoding (${s.encoder === 'x265' ? 'CPU x265' : 'GPU NVEncC'}) ${m[1]}/${count}`,
        0.05 * count + Math.min(1, Number(m[1]) / count) * 0.85 * count);
    };
    log.info(`${tag}: ${count} frames, ${kbps} kbps, encoder rate ${rate[0]}/${rate[1]}, filter graph: ${graph}`);
    await withHwFallback(paths, `${tag} encode`, async (hwArgs) => {
      const inArgs = ['-hide_banner', '-nostdin', '-y'];
      if (cfr) inArgs.push('-copyts');
      if (feed) inArgs.push(...rawInArgs(feed.w, feed.h, tenBit));
      else for (const inp of inputs) { if (inp.video) inArgs.push(...hw(hwArgs)); inArgs.push('-i', inp.file); }
      const common = [...inArgs, '-filter_complex', graph, '-map', '[out]', '-an', '-sn', '-dn', '-fps_mode', 'passthrough'];
      // with the zoom step, its frames go into this ffmpeg's stdin
      let feedP = null;
      const optsA = { onStderrLine: onFf };
      if (feed) {
        optsA.stdin = 'pipe';
        optsA.onStart = (ch) => {
          ch.stdin.on('error', () => { /* the encoder stopped: reported by its own exit */ });
          feedP = feed.run(ch.stdin, hwArgs);
          feedP.catch(() => { try { ch.kill('SIGKILL'); } catch (_) { /* gone */ } });
        };
      }
      const enc = s.encoder === 'x265'
        ? proc.run(paths.ffmpeg, [...common, ...x265Args(info, kbps, tenBit), '-f', 'hevc', hevc], optsA)
        : proc.pipe(
          { bin: paths.ffmpeg, args: [...common, '-pix_fmt', tenBit ? 'yuv420p10le' : 'yuv420p', '-f', 'yuv4mpegpipe', '-strict', '-1', '-'] },
          { bin: paths.nvencc, args: nvenccArgs(info, s, hevc, kbps, tenBit) },
          optsA,
          { onStderrLine: (l) => { if (/error|fail|invalid|unknown option/i.test(l)) log.warn(`NVEncC: ${l}`); } });
      const [re, rf] = await Promise.allSettled([enc, feedP || Promise.resolve()]);
      // the zoom step's own error is the cause when both stopped
      if (rf.status === 'rejected') throw rf.reason;
      if (re.status === 'rejected') throw re.reason;
    });
    const got = await countFrames(paths, hevc);
    if (got !== count) throw new Error(`${tag}: encoder produced ${got} frames, expected ${count}. Export stopped so nothing is out of sync.`);
    log.info(`${tag}: encoded ${got} frames OK`);
    let part = hevc;
    if (wantH10 && (!entries || entries.some((e) => !e))) {
      report(`${tag}: measuring brightness for HDR10+`, 0.9 * count);
      const measured = h10m.matchProfile(h10m.byScene(await h10m.measureHevc(paths, hevc, count, D.w, D.h), tag), h10Ref);
      entries = entries ? entries.map((e, i) => e || measured[i]) : measured;
      if (!template) template = h10RefTemplate || { JSONInfo: { HDR10plusProfile: 'A', Version: '1.0' }, ToolInfo: { Tool: 'hdr10plus_tool', Version: '1.7.2' } };
    }
    if (entries && template) {
      report(`${tag}: adding HDR10+ metadata`, 0.92 * count);
      const json = await h10.writeEntries(paths, entries, template, path.join(work, `${tag}_hdr10plus.json`));
      expectedFp.push(...h10.fingerprints(json));
      const withMeta = path.join(work, `${tag}_hdr10plus.hevc`);
      await h10.inject(paths, part, json, withMeta);
      fs.unlinkSync(part);
      part = withMeta;
    } else {
      for (let n = 0; n < count; n++) expectedFp.push(null);
    }
    if (dvNals) {
      if (dvNals.length !== count) throw new Error(`${tag}: ${dvNals.length} Dolby Vision frames for ${count} video frames`);
      report(`${tag}: adding Dolby Vision metadata`, 0.95 * count);
      const rpu = dovi.writeNals(dvNals, path.join(work, `${tag}_dovi.rpu`));
      expectedDv.push(...dvNals.map(dovi.fingerprint));
      const withDv = path.join(work, `${tag}_dovi.hevc`);
      await dovi.inject(paths, part, rpu, withDv);
      fs.unlinkSync(part);
      part = withDv;
    }
    videoParts.push(part);
  }

  // Dolby Vision for every frame of each clip, ready before encoding starts
  // (a crossfade needs the next clip's too)
  if (dvOut) {
    for (const [k, p] of plan.entries()) {
      const info = p.c.info, name = path.basename(info.path);
      let rpu = p.c.doviRpu && fs.existsSync(p.c.doviRpu) ? p.c.doviRpu : null;
      if (!rpu && info.dvProfile) rpu = await dovi.extract(paths, info, path.join(work, `clip${k + 1}_dovi_src.rpu`));
      if (rpu) log.info(`${name}: keeping its own Dolby Vision (profile ${info.dvProfile}${info.dvProfile === 7 ? ', converted to 8.1' : ''})`);
      else {
        report(`clip${k + 1}: generating Dolby Vision`, 0);
        let hj = null;
        if (info.hasHdr10Plus) {
          let src = p.c.hdr10plusJson;
          if (!src || !fs.existsSync(src)) src = await h10.extract(paths, info.path, path.join(work, `clip${k + 1}_dv_hdr10plus_src.json`));
          if (src) hj = await h10.conformLength(paths, src, info.nFrames, path.join(work, `clip${k + 1}_dv_hdr10plus.json`));
        }
        const out = path.join(work, `clip${k + 1}_dovi_gen.rpu`);
        if (hj) rpu = await dovi.generate(paths, info, { hdr10plusJson: hj, length: info.nFrames }, out);
        else rpu = await generateMeasured(k, p, out);
      }
      p.dvNals = dovi.conform(dovi.readNals(rpu), info.nFrames, name);
    }
  }

  // Dolby Vision for a clip without HDR10+ (as in the SDR->HDR converter): its
  // real brightness is measured and every scene gets its own Level 1, inside the
  // measured MaxCLL/MaxFALL. Falls back to one flat Level 1 from the measurement,
  // and with no measurement at all to the static HDR10 values.
  async function generateMeasured(k, p, out) {
    const info = p.c.info, name = path.basename(info.path);
    const cacheFile = p.c.cache ? path.join(p.c.cache, 'brightness.json') : null;
    const m = await measure.measureCached(paths, info, cacheFile, (f) => report(`clip${k + 1}: measuring brightness for Dolby Vision`, f), s.dvMeasureStep || 1);
    if (m.error) {
      log.warn(`[DV per-scene L1] ${name}: brightness could not be measured (${m.error}), using its static HDR10 values`);
      return dovi.generate(paths, info, { length: info.nFrames }, out);
    }
    const capMax = measure.nitsToPq12(m.maxCLL), capAvg = Math.max(1, measure.nitsToPq12(m.maxFALL));
    const scene = measure.buildSceneShots(m.perSample, info.nFrames, capMax, capAvg, info.knownCuts || []);
    if (!scene.error) {
      log.info(`[DV per-scene L1] ${name}: ${scene.info.shots} scenes (${scene.info.cuts} detected cuts) over ${info.nFrames} frames: ` +
        `max_pq ${scene.info.maxLo}..${scene.info.maxHi} (cap ${capMax}), avg_pq ${scene.info.avgLo}..${scene.info.avgHi} (cap ${capAvg}), min_pq 1`);
      try {
        const r = await dovi.generate(paths, info, { shots: scene.shots, measured: m, length: info.nFrames }, out);
        if (dovi.count(r) === info.nFrames) return r;
        log.warn(`[DV per-scene L1] ${name}: dovi_tool made ${dovi.count(r)} frames for ${info.nFrames}, using flat metadata instead`);
      } catch (e) {
        if (e.cancelled) throw e;
        log.warn(`[DV per-scene L1] ${name}: dovi_tool rejected the per-scene config, using flat metadata instead: ${e.message.split('\n')[0]}`);
      }
      try { fs.rmSync(out, { force: true }); } catch (_) { /* replaced below */ }
    } else {
      log.info(`[DV per-scene L1] ${name}: not used, keeping flat metadata: ${scene.error}`);
    }
    return dovi.generate(paths, info, { measured: m, length: info.nFrames, flat: { max: capMax, avg: Math.min(capAvg, capMax - 1) } }, out);
  }

  async function maskFor(p, tag, frames) {
    if (!mask.hasAnyBox(p.c.tracks || [], rangesOf([...new Set(frames)].sort((a, b) => a - b)))) return null;
    report(`${tag}: drawing blur mask`, 0);
    const m = await mask.renderMask(paths, p.c.info, p.c.tracks, frames, Number(s.padPct) || 0,
      path.join(work, `${tag}_mask.mkv`), (f) => report(`${tag}: drawing blur mask`, f * frames.length * 0.05));
    return m.file;
  }

  // The zoom step's input: ffmpeg does the blur, crop and turning of these frames and sends them raw
  function zoomFeedFor(p, tag, chain, files, boxes) {
    const t = turnedSize(p.c.info, p.rot, p.crop);
    const pf = tenBit ? 'yuv420p10le' : 'yuv420p';
    const g = [...buildChain({ ...chain, inIdx: 0, label: 'zr', raw: true }), `[zr]format=${pf}[out]`].join(';');
    let last = 0;
    return {
      w: p.dims.w, h: p.dims.h,
      run: (stdin, hwArgs) => {
        const args = ['-hide_banner', '-nostdin', '-y'];
        if (cfr) args.push('-copyts');
        files.forEach((f, i) => { if (i === 0) args.push(...hw(hwArgs)); args.push('-i', f); });
        args.push('-filter_complex', g, '-map', '[out]', '-an', '-sn', '-dn', '-fps_mode', 'passthrough', '-pix_fmt', pf, '-f', 'rawvideo', '-');
        return zoomFeed(paths, { args, rawW: t.w, rawH: t.h, boxes, fitW: p.fit.w, fitH: p.fit.h, outW: p.dims.w, outH: p.dims.h, tenBit, sink: stdin,
          onFrame: (k) => { if (k - last >= 10) { last = k; } } });
      },
    };
  }
  // A crossfade side with zoom, made first as a short lossless file at the output size (zoomed, with bars):
  // the crossfade then just reads it
  async function zoomedSide(p, tag, side, files, frames, boxes) {
    const out = path.join(work, `${tag}_zoomed.mkv`);
    const fd = zoomFeedFor(p, tag, side, files, boxes);
    const pf = tenBit ? 'yuv420p10le' : 'yuv420p';
    let feedP = null;
    const r = proc.run(paths.ffmpeg, ['-hide_banner', '-nostdin', '-y', ...rawInArgs(fd.w, fd.h, tenBit), '-c:v', 'ffv1', '-level', '3', '-pix_fmt', pf, out],
      { stdin: 'pipe', onStart: (ch) => { ch.stdin.on('error', () => {}); feedP = fd.run(ch.stdin, []); feedP.catch(() => { try { ch.kill('SIGKILL'); } catch (_) { /* gone */ } }); } });
    const [re, rf] = await Promise.allSettled([r, feedP || Promise.resolve()]);
    if (rf.status === 'rejected') throw rf.reason;
    if (re.status === 'rejected') throw re.reason;
    log.info(`${tag}: ${frames.length} zoomed frames ready for the crossfade`);
    return out;
  }

  for (const [k, p] of plan.entries()) {
    const { c } = p;
    const info = c.info;
    const name = path.basename(info.path);
    const tag = `clip${k + 1}`;
    const L = p.frames.length;
    log.info(`--- ${tag}: ${name}, keeping ${L}/${info.nFrames} frames in ${p.keep.length} part(s): ${JSON.stringify(p.keep)}`);

    // HDR10+ metadata for every kept frame of this clip
    p.entries = null; p.template = null;
    if (info.hasHdr10Plus && h10Keep) {
      let src = c.hdr10plusJson;
      if (!src || !fs.existsSync(src)) src = await h10.extract(paths, info.path, path.join(work, `${tag}_hdr10plus_src.json`));
      if (src) {
        const conf = await h10.conformLength(paths, src, info.nFrames, path.join(work, `${tag}_hdr10plus_full.json`));
        const full = h10.readJson(conf);
        p.template = full;
        p.entries = p.frames.map((f) => full.SceneInfo[f]);
      }
    }

    // 1) the clip's own part (minus frames that go into crossfades)
    const mainIdx = [];
    for (let i = p.head; i < L - p.tail; i++) mainIdx.push(i);
    const mainFrames = mainIdx.map((i) => p.frames[i]);
    const fadeIn = p.head ? 0 : Math.min(p.fadeIn, mainFrames.length);
    const fadeOut = p.tail ? 0 : Math.min(p.fadeOut, mainFrames.length - fadeIn);
    const maskFile = await maskFor(p, tag, mainFrames);
    if (!maskFile) log.info(`${tag}: no plates in these frames, no blur needed`);
    const rate = cfr || tl.nearestStdRate(info.avgFps);
    const chainArgs = { keep: rangesOf(mainFrames), pick: cfr ? cfrPick(p, p.head, L - p.tail) : null, blurStrength: s.blurStrength, blurStyle: s.blurStyle,
      srcW: info.dispW, srcH: info.dispH, outW: p.dims.w, outH: p.dims.h, fitW: p.fit.w, fitH: p.fit.h, tenBit, rot: p.rot, crop: p.crop, deband: cleanupFilter(info, s) };
    if (chainArgs.deband) log.info(`${tag}: cleanup: ${cleanupDesc(chainArgs.deband)}${chainArgs.deband.blocks && chainArgs.deband.post !== GRID_DEBLOCK ? `; ${chainArgs.deband.post}` : ''}`);
    const graph = buildGraph({ ...chainArgs, useMask: !!maskFile, rate, fadeIn, fadeOut, count: mainFrames.length });
    // zoom over time: the frames go through the zoom step, then fades and timing
    const zBoxes = zoomBoxes(c, mainFrames);
    let feed = null, graphZ = null;
    if (zBoxes) {
      log.info(`${tag}: zoom on ${zBoxes.filter(Boolean).length} of ${mainFrames.length} frames (deepest ${Math.max(...zBoxes.filter(Boolean).map((b) => 1 / b.w)).toFixed(2)}x)`);
      feed = zoomFeedFor(p, tag, { ...chainArgs, maskIdx: maskFile ? 1 : null }, [info.path, ...(maskFile ? [maskFile] : [])], zBoxes);
      let extra = '';
      if (fadeIn > 0) extra += `fade=t=in:start_frame=0:nb_frames=${fadeIn},`;
      if (fadeOut > 0) extra += `fade=t=out:start_frame=${mainFrames.length - fadeOut}:nb_frames=${fadeOut},`;
      graphZ = `[0:v]setpts=N/25/TB[v];${finish('v', { rate, tenBit, extra })}`;
    }
    let entries = null;
    if (p.entries) {
      entries = mainIdx.map((i, j) => {
        let e = p.entries[i];
        if (j < fadeIn) e = h10.fadeEntry(e, j / fadeIn);
        else if (j >= mainFrames.length - fadeOut) e = h10.fadeEntry(e, 1 - (j - (mainFrames.length - fadeOut)) / fadeOut);
        return e;
      });
    }
    if (fadeIn || fadeOut) log.info(`${tag}: fade from black over ${fadeIn} frame(s), to black over ${fadeOut} frame(s)`);
    await encodePart({ tag, inputs: [{ file: info.path, video: true }, ...(maskFile ? [{ file: maskFile }] : [])],
      graph: graphZ || graph, feed, info, kbps: kbpsFor(p), rate, count: mainFrames.length, entries, template: p.template,
      // Dolby Vision: each frame keeps its own source frame's RPU
      dvNals: p.dvNals ? mainFrames.map((f) => p.dvNals[f]) : null });
    if (maskFile) fs.unlinkSync(maskFile);
    pushTimes(mainIdx.map((i) => p.dur[i]));
    doneFrames += mainFrames.length;

    // 2) crossfade into the next clip
    const tn = trans[k + 1];
    if (tn && tn.type === 'cross') {
      const B = plan[k + 1];
      const ttag = `cross${k + 1}-${k + 2}`;
      // B's HDR10+ is needed now, read it ahead
      if (B.c.info.hasHdr10Plus && h10Keep && !B.entries) {
        let src = B.c.hdr10plusJson;
        if (!src || !fs.existsSync(src)) src = await h10.extract(paths, B.c.info.path, path.join(work, `${ttag}_b_src.json`));
        if (src) {
          const full = h10.readJson(await h10.conformLength(paths, src, B.c.info.nFrames, path.join(work, `${ttag}_b_full.json`)));
          B.template = full; B.entries = B.frames.map((f) => full.SceneInfo[f]);
        }
      }
      const K = tn.K;
      const aFrames = p.frames.slice(L - K), bFrames = B.frames.slice(0, K);
      const mA = await maskFor(p, `${ttag}a`, aFrames);
      const mB = await maskFor(B, `${ttag}b`, bFrames);
      let sideA = { keep: rangesOf(aFrames), pick: cfr ? cfrPick(p, L - K, L) : null, srcW: info.dispW, srcH: info.dispH, rot: p.rot, crop: p.crop, fitW: p.fit.w, fitH: p.fit.h, deband: cleanupFilter(info, s) };
      let sideB = { keep: rangesOf(bFrames), pick: cfr ? cfrPick(B, 0, K) : null, srcW: B.c.info.dispW, srcH: B.c.info.dispH, rot: B.rot, crop: B.crop, fitW: B.fit.w, fitH: B.fit.h, deband: cleanupFilter(B.c.info, s) };
      let fileA = info.path, fileB = B.c.info.path, zA = null, zB = null;
      // a side with zoom is made first (zoomed, at the output size), then read as it is
      const boxA = zoomBoxes(c, aFrames), boxB = zoomBoxes(B.c, bFrames);
      const done = (W, H) => ({ keep: [[0, K - 1]], pick: null, srcW: W, srcH: H, rot: 0, crop: null, fitW: W, fitH: H });
      if (boxA) { zA = await zoomedSide(p, `${ttag}a`, { ...sideA, blurStrength: s.blurStrength, blurStyle: s.blurStyle, outW: p.dims.w, outH: p.dims.h, tenBit, maskIdx: mA ? 1 : null }, [info.path, ...(mA ? [mA] : [])], aFrames, boxA); fileA = zA; sideA = done(p.dims.w, p.dims.h); }
      if (boxB) { zB = await zoomedSide(B, `${ttag}b`, { ...sideB, blurStrength: s.blurStrength, blurStyle: s.blurStyle, outW: p.dims.w, outH: p.dims.h, tenBit, maskIdx: mB ? 1 : null }, [B.c.info.path, ...(mB ? [mB] : [])], bFrames, boxB); fileB = zB; sideB = done(p.dims.w, p.dims.h); }
      const useMA = mA && !boxA, useMB = mB && !boxB;
      const inputs = [{ file: fileA, video: !zA }, { file: fileB, video: !zB }];
      if (useMA) inputs.push({ file: mA });
      if (useMB) inputs.push({ file: mB });
      const graphX = buildCrossGraph({
        a: { inIdx: 0, maskIdx: useMA ? 2 : null, ...sideA },
        b: { inIdx: 1, maskIdx: useMB ? (useMA ? 3 : 2) : null, ...sideB },
        K, blurStrength: s.blurStrength, blurStyle: s.blurStyle, outW: p.dims.w, outH: p.dims.h,
        rate: cfr || tl.nearestStdRate(B.c.info.avgFps), tenBit });
      let xEntries = null;
      if (p.entries && B.entries) {
        xEntries = [];
        for (let i = 0; i < K; i++) xEntries.push(h10.blendEntry(p.entries[L - K + i], B.entries[i], 1 - i / K));
      } else if (p.entries || B.entries) {
        log.info(`${ttag}: only one of the two clips has HDR10+, so the crossfade's ${wantH10 ? 'HDR10+ is measured from its picture' : 'frames are written without it ("Add HDR10+" is off)'}`);
      }
      // Dolby Vision for a crossfade frame: the RPU of whichever clip is more visible in it
      const xDv = p.dvNals && B.dvNals ? aFrames.map((fa, i) => (1 - i / K >= 0.5 ? p.dvNals[fa] : B.dvNals[bFrames[i]])) : null;
      await encodePart({ tag: ttag, inputs, graph: graphX, info: B.c.info, kbps: Math.max(kbpsFor(p), kbpsFor(B)),
        rate: cfr || tl.nearestStdRate(B.c.info.avgFps), count: K, entries: xEntries, template: B.template || p.template, dvNals: xDv });
      [mA, mB, zA, zB].forEach((m) => m && fs.unlinkSync(m));
      pushTimes(B.dur.slice(0, K)); // shown with B's timing, so B stays in sync afterwards
      doneFrames += K;
    }

    // 3) audio for this clip's frames (slowed the same way as the video)
    const speeds = p.speeds;
    const pieces = [];
    for (const [a, b] of p.keep) {
      let pa = a;
      for (let f = a; f <= b; f++) {
        const sp = tl.speedAt(speeds, f);
        if (f === b || tl.speedAt(speeds, f + 1) !== sp) { pieces.push([pa, f, sp]); pa = f + 1; }
      }
    }
    const srcEnd = (f) => (f + 1 < info.nFrames ? info.times[f + 1] : info.times[f] + info.lastDur);
    const slowPieces = pieces.filter((x) => x[2] < 1);
    if (slowPieces.length) {
      log.info(`${tag}: slow motion on ${slowPieces.length} part(s): ` +
        slowPieces.map(([a, b, sp]) => `frames ${a}-${b} at 1/${+(1 / sp).toFixed(2)}`).join(', ') +
        `; audio there is ${s.slowAudio === 'mute' ? 'silent' : s.slowAudio === 'tape' ? 'slowed down and deeper' : 'slowed down (pitch kept)'}`);
    }
    if (anyAudio && slowPieces.length && hasRubberband === undefined) {
      hasRubberband = await ffmpegHasFilter(paths, 'rubberband');
      if (!hasRubberband && s.slowAudio !== 'mute' && s.slowAudio !== 'tape') {
        log.warn('This ffmpeg has no rubberband filter; using atempo for slowed audio (timing is less exact)');
      }
    }
    if (anyAudio) {
      report(`${tag}: cutting audio`, 0);
      const wav = path.join(work, `${tag}.wav`);
      const segs = pieces.map(([a, b, sp]) => [info.times[a], srcEnd(b), sp]);
      // sound fades with the picture for "fade through black"
      const aIn = p.fadeIn ? sumDur(p, 0, p.fadeIn) : 0;
      const aOut = p.fadeOut ? sumDur(p, L - p.fadeOut, p.fadeOut) : 0;
      // with one fixed frame rate the clip's video is a fraction of a frame longer or shorter
      const fit = cfr ? `,apad=whole_dur=${p.len.toFixed(6)},atrim=end=${p.len.toFixed(6)}` : '';
      const afade = fit + (aIn ? `,afade=t=in:st=0:d=${aIn.toFixed(6)}` : '') +
        (aOut ? `,afade=t=out:st=${(p.len - aOut).toFixed(6)}:d=${aOut.toFixed(6)}` : '');
      if (info.audio.length) {
        const fc = [`[0:a:0]asplit=${segs.length}${segs.map((_, j) => `[s${j}]`).join('')}`];
        segs.forEach(([st, en, sp], j) => {
          let chain = `[s${j}]atrim=start=${st.toFixed(6)}:end=${en.toFixed(6)},asetpts=PTS-STARTPTS`;
          if (sp < 1) {
            const d = ((en - st) / sp).toFixed(6);
            const sr = info.audio[0].sampleRate || 48000;
            let slow;
            if (s.slowAudio === 'mute') slow = `asetrate=${Math.round(sr * sp)},aresample=${sr},volume=0`;
            else if (s.slowAudio === 'tape') slow = `asetrate=${Math.round(sr * sp)},aresample=${sr}`; // deeper, like a slowed tape
            else slow = hasRubberband ? `rubberband=tempo=${sp}:window=short` : tl.atempoChain(sp); // same pitch, slower (short window keeps sharp sounds sharp)
            // padded/trimmed to exactly the slowed video length
            chain += `,${slow},apad=whole_dur=${d},atrim=end=${d}`;
          }
          fc.push(`${chain}[a${j}]`);
        });
        fc.push(`${segs.map((_, j) => `[a${j}]`).join('')}concat=n=${segs.length}:v=0:a=1${afade}[aout]`);
        await proc.run(paths.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-copyts', '-i', info.path,
          '-filter_complex', fc.join(';'), '-map', '[aout]', '-c:a', 'pcm_s24le', wav]);
      } else {
        log.info(`${tag}: no audio track, inserting ${p.len.toFixed(3)} s of silence to keep the join in sync`);
        await proc.run(paths.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-f', 'lavfi', '-i',
          `anullsrc=r=${firstAudio.sampleRate}:cl=stereo`, '-t', p.len.toFixed(6), '-c:a', 'pcm_s24le', wav]);
      }
      audioParts.push({ wav, len: p.len });
    }
    report(`${tag}: done`, 0);
  }
  const totalKept = totalOut;

  // ---- join + mux -------------------------------------------------------
  onProgress({ stage: 'Joining and writing the final file', overall: 0.96 });
  const allHevc = path.join(work, 'video.hevc');
  if (videoParts.length === 1) fs.renameSync(videoParts[0], allHevc);
  else {
    const out = fs.createWriteStream(allHevc);
    for (const v of videoParts) {
      await new Promise((res, rej) => { const r = fs.createReadStream(v); r.on('error', rej); r.on('end', res); r.pipe(out, { end: false }); });
      fs.unlinkSync(v);
    }
    await new Promise((res) => out.end(res));
  }
  log.file(`Joined video: ${allHevc} (${videoParts.length} part(s))`);
  const tsFile = path.join(work, 'timestamps.txt');
  fs.writeFileSync(tsFile, '# timestamp format v2\n' + tsLines.join('\n') + '\n');
  log.file(`Timestamps: ${tsFile} (${tsLines.length} frames, ${tOffset.toFixed(3)} s)`);

  const ref = plan[0].c.info;
  const mkvArgs = ['-o', path.join(work, 'video.mkv'), '--timestamps', `0:${tsFile}`];
  const cp = H273_PRIM[ref.colorPrimaries], ct = H273_TRC[ref.colorTransfer], cm = H273_MAT[ref.colorSpace];
  if (cm) mkvArgs.push('--colour-matrix', `0:${cm}`);
  mkvArgs.push('--colour-range', '0:1');
  if (ct) mkvArgs.push('--colour-transfer-characteristics', `0:${ct}`);
  if (cp) mkvArgs.push('--colour-primaries', `0:${cp}`);
  const refMaxCll = SM.maxCll || ref.maxCll, refMd = SM.masterDisplay || ref.masterDisplay;
  if (refMaxCll) {
    const [mc, mf] = refMaxCll.split(',');
    mkvArgs.push('--max-content-light', `0:${mc}`, '--max-frame-light', `0:${mf}`);
  }
  const md = /G\((\d+),(\d+)\)B\((\d+),(\d+)\)R\((\d+),(\d+)\)WP\((\d+),(\d+)\)L\((\d+),(\d+)\)/.exec(refMd || '');
  if (md) {
    const c = (v) => (Number(v) / 50000).toFixed(5);
    mkvArgs.push('--chromaticity-coordinates', `0:${c(md[5])},${c(md[6])},${c(md[1])},${c(md[2])},${c(md[3])},${c(md[4])}`,
      '--white-colour-coordinates', `0:${c(md[7])},${c(md[8])}`,
      '--max-luminance', `0:${(Number(md[9]) / 10000).toFixed(4)}`, '--min-luminance', `0:${(Number(md[10]) / 10000).toFixed(4)}`);
  }
  mkvArgs.push(allHevc);
  await proc.run(paths.mkvmerge, mkvArgs, { allowFail: true }).then((r) => {
    // mkvmerge exit 1 = warnings only
    if (r.code !== 0 && r.code !== 1) throw new Error(`mkvmerge failed (exit ${r.code}):\n${r.stderrTail}`);
  });
  fs.unlinkSync(allHevc);

  let audioWav = null;
  if (audioParts.length) {
    audioWav = path.join(work, 'audio.wav');
    const ch = firstAudio.channels || 2;
    const sr = firstAudio.sampleRate || 48000;
    const fc = audioParts.map((_, j) => `[${j}:a]aresample=${sr},aformat=sample_fmts=s32:channel_layouts=${firstAudio.layout || (ch === 1 ? 'mono' : 'stereo')}[x${j}]`);
    // join one by one: plain join, or a crossfade where the pictures crossfade
    let curLab = 'x0', curLen = audioParts[0].len;
    for (let j = 1; j < audioParts.length; j++) {
      const t = trans[j];
      if (t && t.type === 'cross') {
        // the first clip's sound is made to end exactly where the second clip's
        // picture is fully in, then both sounds are crossfaded over that time
        const L1 = curLen - t.dA + t.dB;
        fc.push(`[${curLab}]apad=whole_dur=${L1.toFixed(6)},atrim=end=${L1.toFixed(6)}[p${j}]`);
        fc.push(`[p${j}][x${j}]acrossfade=d=${t.dB.toFixed(6)}:c1=tri:c2=tri[j${j}]`);
        curLen = L1 - t.dB + audioParts[j].len;
      } else {
        fc.push(`[${curLab}][x${j}]concat=n=2:v=0:a=1[j${j}]`);
        curLen += audioParts[j].len;
      }
      curLab = `j${j}`;
    }
    await proc.run(paths.ffmpeg, ['-hide_banner', '-nostdin', '-y', ...audioParts.flatMap((a) => ['-i', a.wav]),
      '-filter_complex', fc.join(';'), '-map', `[${curLab}]`, '-c:a', 'pcm_s24le', audioWav]);
    audioParts.forEach((a) => fs.unlinkSync(a.wav));
    log.info(`Audio joined: ${curLen.toFixed(3)} s (video ${tOffset.toFixed(3)} s)`);
  }

  const isMp4 = (s.container || 'mp4') === 'mp4';
  const aKbps = Number(s.audioKbps) > 0 ? Number(s.audioKbps)
    : Math.max(96, Math.round(((firstAudio && firstAudio.bitrate) || 256000) / 1000));
  const fin = ['-hide_banner', '-nostdin', '-y', '-i', path.join(work, 'video.mkv')];
  if (audioWav) fin.push('-i', audioWav);
  fin.push('-map', '0:v:0');
  if (audioWav) fin.push('-map', '1:a:0', '-c:a', 'aac', '-b:a', `${aKbps}k`);
  fin.push('-c:v', 'copy');
  // mkvmerge gives the last frame the clip's most common frame length, which
  // is wrong after slow motion; set the real one (timestamps untouched).
  const lastPts = Math.floor(Number(tsLines[tsLines.length - 1]) - 0.5);
  fin.push('-bsf:v', `setts=pts=PTS:dts=DTS:duration='if(gte(PTS,${lastPts}),${Math.max(1, Math.round(lastFrameMs))},DURATION)'`);
  if (isMp4) fin.push('-tag:v', 'hvc1', '-movflags', '+faststart');
  // the MP4/MKV Dolby Vision record (made by mkvmerge) is only written with this
  if (dvOut) fin.push('-strict', 'unofficial');
  fin.push(outPath);
  await proc.run(paths.ffmpeg, fin);
  log.file(`Final file written: ${outPath}`);

  // ---- verify -------------------------------------------------------------
  onProgress({ stage: 'Checking the result', overall: 0.98 });
  const verify = { frames: null, hdr10plus: null, duration: null };
  const outFrames = await countFrames(paths, outPath);
  verify.frames = { expected: totalKept, got: outFrames, ok: outFrames === totalKept };
  const wantFp = expectedFp.filter((x) => x !== null);
  if (wantFp.length) {
    const vj = path.join(work, 'verify_hdr10plus.json');
    // hdr10plus_tool refuses a file whose first frames have no HDR10+, so when
    // the video starts with a clip without it, the check starts at the first
    // part that has it (every part starts on a keyframe).
    const n0 = expectedFp.findIndex((x) => x !== null);
    const got = n0 > 0 ? await h10.extractFromFrame(paths, outPath, n0, vj) : await h10.extract(paths, outPath, vj);
    if (!got) verify.hdr10plus = { ok: false, msg: 'no HDR10+ metadata found in the output' };
    else {
      const fp = h10.fingerprints(vj);
      const exp = expectedFp.slice(n0);
      let mism = 0, first = -1;
      // Parts without HDR10+ carry no entries. hdr10plus_tool extract fills such
      // gaps with a neighbouring entry, so then only the frames that should
      // carry HDR10+ are compared, at their own positions.
      const filled = fp.length === exp.length;
      const want = filled ? exp : wantFp;
      for (let n = 0; n < Math.max(fp.length, want.length); n++) {
        if (want[n] === null) continue;
        if (fp[n] !== want[n]) { mism++; if (first < 0) first = n + (filled ? n0 : 0); }
      }
      verify.hdr10plus = { ok: mism === 0 && fp.length === want.length, frames: wantFp.length, mismatches: mism, firstMismatch: first };
    }
  }
  // Dolby Vision: every frame's RPU, in order, plus the file's Dolby Vision record
  if (dvOut) {
    const got = await dovi.extractPlain(paths, outPath, path.join(work, 'verify_dovi.rpu'));
    if (!got) verify.dolbyVision = { ok: false, msg: 'no Dolby Vision metadata found in the output' };
    else {
      const fp = dovi.readNals(got).map(dovi.fingerprint);
      let mism = 0, first = -1;
      for (let n = 0; n < Math.max(fp.length, expectedDv.length); n++) {
        if (fp[n] !== expectedDv[n]) { mism++; if (first < 0) first = n; }
      }
      const rec = await probe.dvInfo(paths, outPath);
      verify.dolbyVision = { ok: mism === 0 && fp.length === expectedDv.length && !!rec.dvProfile, frames: fp.length,
        mismatches: mism, firstMismatch: first, profile: rec.dvProfile ? `${rec.dvProfile}.${rec.dvCompat ?? ''}` : null };
      if (!rec.dvProfile) verify.dolbyVision.msg = 'the file has the Dolby Vision data but no Dolby Vision record';
    }
  }
  verify.duration = { expected: +tOffset.toFixed(3) };
  log.info(`Verify: ${JSON.stringify(verify)}`);
  if (!verify.frames.ok) throw new Error(`Output has ${outFrames} frames, expected ${totalKept}.`);
  if (verify.dolbyVision && !verify.dolbyVision.ok) {
    const e = new Error(`The file was written, but the Dolby Vision check failed: ${verify.dolbyVision.msg || `${verify.dolbyVision.mismatches} frame(s) differ, first at frame ${verify.dolbyVision.firstMismatch}`}`);
    e.keepOutput = true;
    throw e;
  }
  if (verify.hdr10plus && !verify.hdr10plus.ok) {
    const e = new Error(`The file was written, but the HDR10+ check failed: ${JSON.stringify(verify.hdr10plus)}`);
    e.keepOutput = true;
    throw e;
  }
  log.info(`=== Export finished: ${outPath}`);
  onProgress({ stage: 'Done', overall: 1 });
  return { outPath, verify, frames: totalKept, seconds: tOffset, fps: cfr ? tl.rateLabel(cfr) : null };
}

module.exports = { exportProject, buildGraph, buildCrossGraph, outDims, nvenccArgs, x265Args };
