'use strict';
// Worker thread for raw clips: decodes and develops frames (core/mcraw.js, core/rawdev.js).
// Messages: { id, cmd: 'analyze', file, i, ap, step } -> { id, stats, meta }
//           { id, cmd: 'develop', file, i, fp, bin } -> { id, W, H, Y, U, V (transferred), cll, fall }
//           (bin: 2 = half size, for the Grade panel's quick preview: 2x2 sensor sites of the same colour averaged)
//           { id, cmd: 'close' }
const { parentPort } = require('worker_threads');
const mcraw = require('./mcraw');
const dev = require('./rawdev');
const stab = require('./rawstab');

const handles = new Map();
let bayerBuf = null, binBuf = null;
const work = {};
// Half-size mosaic with the same colour layout. Every output site samples its colour's sites at the same spot
// (bilinear on that colour's lattice), so red, green and blue stay aligned (plain 2x2 averaging would shift
// them against each other by a sensor pixel: coloured fringes on every edge).
function bin2(b, W, H) {
  const W2 = (W >> 2) << 1, H2 = (H >> 2) << 1;
  if (!binBuf || binBuf.length !== W2 * H2) binBuf = new Float32Array(W2 * H2);
  const cx = (v, n) => (v < 0 ? 0 : v >= n ? n - 1 : v);
  for (let y = 0; y < H2; y++) {
    const oy = y & 1, fy = (0.5 - oy) / 2, j0 = y + Math.floor(fy), ty = fy - Math.floor(fy);
    const r0 = (2 * cx(j0, H >> 1) + oy) * W, r1 = (2 * cx(j0 + 1, H >> 1) + oy) * W;
    for (let x = 0; x < W2; x++) {
      const ox = x & 1, fx = (0.5 - ox) / 2, i0 = x + Math.floor(fx), tx = fx - Math.floor(fx);
      const c0 = 2 * cx(i0, W >> 1) + ox, c1 = 2 * cx(i0 + 1, W >> 1) + ox;
      binBuf[y * W2 + x] = (b[r0 + c0] * (1 - tx) + b[r0 + c1] * tx) * (1 - ty) + (b[r1 + c0] * (1 - tx) + b[r1 + c1] * tx) * ty;
    }
  }
  return { bayer: binBuf, W: W2, H: H2 };
}
function handle(file) {
  let h = handles.get(file);
  if (!h) { h = mcraw.open(file); handles.set(file, h); }
  return h;
}
parentPort.on('message', (msg) => {
  const { id } = msg;
  try {
    if (msg.cmd === 'close') { for (const h of handles.values()) mcraw.close(h); handles.clear(); parentPort.postMessage({ id, ok: true }); return; }
    const h = handle(msg.file);
    const fr = mcraw.readFrame(h, msg.i, bayerBuf);
    bayerBuf = fr.bayer;
    const W = fr.meta.width, H = fr.meta.height;
    if (msg.cmd === 'thumb') {
      const t = stab.thumb(fr.bayer, W, H, dev.CFA_MAP[msg.cfa] || dev.CFA_MAP.rggb, msg.black, msg.white);
      parentPort.postMessage({ id, tw: t.tw, th: t.th, data: t.data }, [t.data.buffer]);
    } else if (msg.cmd === 'analyze') {
      const stats = dev.analyzeFrame(fr.bayer, W, H, msg.ap, msg.step || 2);
      parentPort.postMessage({ id, stats });
    } else if (msg.cmd === 'develop') {
      const src = msg.bin === 2 ? bin2(fr.bayer, W, H) : { bayer: fr.bayer, W, H };
      let o = dev.developFrame(src.bayer, src.W, src.H, msg.fp, work);
      // stabilization: the frame moved and cropped (msg.stab: { cx, cy, r, ow, oh } in full-size pixels)
      if (msg.stab) { const k = msg.bin === 2 ? 0.5 : 1; o = { ...stab.warp(o, { cx: msg.stab.cx * k, cy: msg.stab.cy * k, r: msg.stab.r }, (Math.round(msg.stab.ow * k / 2) * 2), (Math.round(msg.stab.oh * k / 2) * 2)), cll: o.cll, fall: o.fall }; }
      parentPort.postMessage({ id, W: o.W, H: o.H, Y: o.Y, U: o.U, V: o.V, cll: o.cll, fall: o.fall }, [o.Y.buffer, o.U.buffer, o.V.buffer]);
    } else throw new Error(`unknown command ${msg.cmd}`);
  } catch (e) {
    parentPort.postMessage({ id, error: String((e && e.message) || e) });
  }
});
