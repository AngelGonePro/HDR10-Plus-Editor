'use strict';
// Worker thread for raw clips: decodes and develops frames (core/mcraw.js, core/rawdev.js).
// Messages: { id, cmd: 'analyze', file, i, ap, step } -> { id, stats, meta }
//           { id, cmd: 'develop', file, i, fp, bin } -> { id, W, H, Y, U, V (transferred), cll, fall }
//           (bin: 2 / 4 = half / quarter size: each 2x2 / 4x4 sensor cell is one pixel, see developFrame's fp.cell;
//           the import's preview and the Grade panel)
//           { id, cmd: 'close' }
const { parentPort } = require('worker_threads');
const mcraw = require('./mcraw');
const dev = require('./rawdev');
const stab = require('./rawstab');

const handles = new Map();
let bayerBuf = null;
const work = {};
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
      const bin = msg.bin === 4 ? 4 : msg.bin === 2 ? 2 : 1;
      let o = dev.developFrame(fr.bayer, W, H, bin > 1 ? { ...msg.fp, cell: bin } : msg.fp, work);
      // stabilization: the frame moved and cropped (msg.stab: { cx, cy, r, ow, oh } in full-size pixels)
      if (msg.stab) { const k = 1 / bin; o = { ...stab.warp(o, { cx: msg.stab.cx * k, cy: msg.stab.cy * k, r: msg.stab.r }, (Math.round(msg.stab.ow * k / 2) * 2), (Math.round(msg.stab.oh * k / 2) * 2)), cll: o.cll, fall: o.fall }; }
      parentPort.postMessage({ id, W: o.W, H: o.H, Y: o.Y, U: o.U, V: o.V, cll: o.cll, fall: o.fall }, [o.Y.buffer, o.U.buffer, o.V.buffer]);
    } else throw new Error(`unknown command ${msg.cmd}`);
  } catch (e) {
    parentPort.postMessage({ id, error: String((e && e.message) || e) });
  }
});
