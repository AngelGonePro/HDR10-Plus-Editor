'use strict';
// Zoom over time, at export: one 4:2:0 frame (8- or 10-bit, as ffmpeg's yuv420p / yuv420p10le) -> the part of it
// inside `box`, enlarged (or reduced) to fw x fh with a Lanczos-3 filter at sub-pixel precision, placed at
// (px, py) in an ow x oh frame of black. Chroma is resampled at its own sites (MPEG-2 / HEVC default: level with
// the even luma columns, half-way between luma rows), so colour stays on its edges when enlarged.
// Runs as a worker thread (message: { id, buf, W, H, bits, box, fw, fh, ow, oh, px, py } -> { id, buf }) and can
// be required for its functions.
const { parentPort } = require('worker_threads');

const A = 3;
function lanczos(x) {
  if (x === 0) return 1;
  if (x <= -A || x >= A) return 0;
  const p = Math.PI * x;
  return (A * Math.sin(p) * Math.sin(p / A)) / (p * p);
}

// weights for one axis: output sample i (0..n-1) reads source position pos(i) (in source sample units, sample k at
// k); `scale` = source samples per output sample (> 1 = reducing: the filter widens so nothing aliases)
function axisWeights(n, pos, scale, srcN) {
  const s = Math.max(1, scale), sup = A * s;
  const taps = Math.ceil(2 * sup) + 1;
  const idx = new Int32Array(n * taps), wt = new Float32Array(n * taps);
  for (let i = 0; i < n; i++) {
    const c = pos(i), k0 = Math.floor(c - sup) + 1;
    let sum = 0;
    for (let t = 0; t < taps; t++) {
      const k = k0 + t, w = lanczos((k - c) / s);
      idx[i * taps + t] = k < 0 ? 0 : k >= srcN ? srcN - 1 : k;
      wt[i * taps + t] = w; sum += w;
    }
    if (sum !== 0) for (let t = 0; t < taps; t++) wt[i * taps + t] /= sum;
  }
  return { idx, wt, taps };
}

// one plane: src (sw x sh) -> dst rectangle (dw x dh at dx, dy inside a plane dstride wide)
function resamplePlane(src, sw, sh, dst, dstride, dx, dy, dw, dh, posX, posY, scX, scY, max) {
  const H = axisWeights(dw, posX, scX, sw), V = axisWeights(dh, posY, scY, sh);
  // source rows that are needed
  let r0 = sh, r1 = -1;
  for (let i = 0; i < V.idx.length; i++) { if (V.wt[i] !== 0) { const r = V.idx[i]; if (r < r0) r0 = r; if (r > r1) r1 = r; } }
  if (r1 < r0) return;
  const rows = r1 - r0 + 1;
  const tmp = new Float32Array(rows * dw);
  const ht = H.taps, hi = H.idx, hw = H.wt;
  for (let r = 0; r < rows; r++) {
    const so = (r0 + r) * sw, to = r * dw;
    for (let x = 0; x < dw; x++) {
      let acc = 0;
      const b = x * ht;
      for (let t = 0; t < ht; t++) acc += src[so + hi[b + t]] * hw[b + t];
      tmp[to + x] = acc;
    }
  }
  // vertical: whole rows at a time (sequential memory, which is what makes this fast)
  const vt = V.taps, vi = V.idx, vw = V.wt;
  const acc = new Float32Array(dw);
  for (let y = 0; y < dh; y++) {
    const b = y * vt, oo = (dy + y) * dstride + dx;
    acc.fill(0);
    for (let t = 0; t < vt; t++) {
      const w = vw[b + t];
      if (w === 0) continue;
      const ro = (vi[b + t] - r0) * dw;
      for (let x = 0; x < dw; x++) acc[x] += tmp[ro + x] * w;
    }
    for (let x = 0; x < dw; x++) {
      const v = Math.round(acc[x]);
      dst[oo + x] = v < 0 ? 0 : v > max ? max : v;
    }
  }
}

// frame: Uint8Array (8-bit) or Uint16Array (10-bit) holding Y, U, V planes of W x H 4:2:0
// box: { x, y, w, h } in luma pixels of the frame (fractions allowed)
function zoomFrame(frame, W, H, bits, box, fw, fh, ow, oh, px, py) {
  const T = bits > 8 ? Uint16Array : Uint8Array, max = (1 << bits) - 1;
  const W2 = W >> 1, H2 = H >> 1, ow2 = ow >> 1, oh2 = oh >> 1;
  const Y = frame.subarray(0, W * H), U = frame.subarray(W * H, W * H + W2 * H2), V = frame.subarray(W * H + W2 * H2, W * H + 2 * W2 * H2);
  const out = new T(ow * oh + 2 * ow2 * oh2);
  const oY = out.subarray(0, ow * oh), oU = out.subarray(ow * oh, ow * oh + ow2 * oh2), oV = out.subarray(ow * oh + ow2 * oh2);
  // black around the picture (limited range)
  const sh = bits - 8;
  oY.fill(16 << sh); oU.fill(128 << sh); oV.fill(128 << sh);
  const sx = box.w / fw, sy = box.h / fh;
  // luma: output pixel i (centre i + 0.5) shows the frame at box.x + (i + 0.5) * sx (continuous), sample k at k + 0.5
  resamplePlane(Y, W, H, oY, ow, px, py, fw, fh, (i) => box.x + (i + 0.5) * sx - 0.5, (j) => box.y + (j + 0.5) * sy - 0.5, sx, sy, max);
  // chroma: sample i sits at luma position 2i + 0.5 across (with the even column) and 2j + 1 down (between rows)
  const cfw = fw >> 1, cfh = fh >> 1, cpx = px >> 1, cpy = py >> 1;
  const cx = (i) => (box.x + (2 * i + 0.5) * sx - 0.5) / 2, cy = (j) => (box.y + (2 * j + 1) * sy - 1) / 2;
  resamplePlane(U, W2, H2, oU, ow2, cpx, cpy, cfw, cfh, cx, cy, sx, sy, max);
  resamplePlane(V, W2, H2, oV, ow2, cpx, cpy, cfw, cfh, cx, cy, sx, sy, max);
  return out;
}

if (parentPort) {
  parentPort.on('message', (m) => {
    try {
      const T = m.bits > 8 ? Uint16Array : Uint8Array;
      const frame = new T(m.buf.buffer, m.buf.byteOffset, m.buf.byteLength / T.BYTES_PER_ELEMENT);
      const out = zoomFrame(frame, m.W, m.H, m.bits, m.box, m.fw, m.fh, m.ow, m.oh, m.px, m.py);
      parentPort.postMessage({ id: m.id, buf: out }, [out.buffer]);
    } catch (e) { parentPort.postMessage({ id: m.id, error: e.message }); }
  });
}

module.exports = { zoomFrame, axisWeights, lanczos };
