'use strict';
// Raw development: Bayer sensor data -> HDR10 picture (BT.2020, PQ, 10-bit 4:2:0).
// Pure functions, used by the worker threads (core/rawworker.js).
//
// Colour follows the DNG specification (as MotionCam's own DNG export):
//   white balance from the frame's AsShotNeutral, ForwardMatrix 1/2 (or the inverse
//   ColorMatrix) interpolated by the colour temperature of that neutral, camera ->
//   XYZ (D50) -> Bradford -> XYZ (D65) -> BT.2020 linear. A neutral at the sensor's
//   clip level becomes RGB (1,1,1).
// Tone (display-referred, in nits) - the lessons of the SDR->HDR converter:
//   - mid-tones stay 1:1 (scene light * exposure), only highlights are compressed,
//     by a smooth shoulder that approaches the peak but never flattens (no clipped
//     "glass light" blobs), on max(R,G,B) so bright colours keep their hue
//   - a gentle toe keeps true black black (no milky blacks) without crushing shadows
//   - colours: gamut handled by moving toward grey at equal luminance (no hue shifts,
//     saturated reds keep their chroma); a mild vibrance that leaves skin alone
//     (a global vibrance turned skin orange in the converter); highlights near the
//     peak turn toward white like film / real displays
//   - sensor-clipped areas turn neutral white (no pink / magenta highlights)
//   - no temporal filtering of any kind (no ghosting / trails)
//   - sharpening on the PQ luma only, above the noise, scaled down for high ISO

// ---------------------------------------------------------------- matrices
const mul3 = (a, b) => { const r = new Array(9); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j]; return r; };
const mulv = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
function inv3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!det || !Number.isFinite(det)) return null;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}
const D50 = [0.96422, 1, 0.82521], D65 = [0.95047, 1, 1.08883];
const BRADFORD = [0.8951, 0.2664, -0.1614, -0.7502, 1.7135, 0.0367, 0.0389, -0.0685, 1.0296];
function adapt(srcW, dstW) {
  const s = mulv(BRADFORD, srcW), d = mulv(BRADFORD, dstW);
  return mul3(inv3(BRADFORD), mul3([d[0] / s[0], 0, 0, 0, d[1] / s[1], 0, 0, 0, d[2] / s[2]], BRADFORD));
}
// XYZ (D65) -> BT.2020 linear RGB
const XYZ_TO_2020 = [1.7166512, -0.3556708, -0.2533663, -0.6666844, 1.6164812, 0.0157685, 0.0176399, -0.0427706, 0.9421031];
const LUMA = [0.2627, 0.6780, 0.0593];

// DNG illuminant codes -> colour temperature (K)
const ILLUM_K = { 1: 5500, 2: 4150, 3: 2856, 4: 5500, 9: 5500, 10: 6500, 11: 7500, 12: 6430, 13: 5000, 14: 4150, 15: 3450, 17: 2856, 18: 4874, 19: 6774, 20: 5503, 21: 6504, 22: 7504, 23: 5003, 24: 3200 };
// xy chromaticity <-> CCT (McCamy / CIE daylight locus approximations; good to a few K in 2500-10000 K)
function xyToCct(x, y) { const n = (x - 0.3320) / (0.1858 - y); return 449 * n ** 3 + 3525 * n ** 2 + 6823.3 * n + 5520.33; }
function xyzToXy(X) { const s = X[0] + X[1] + X[2]; return s > 0 ? [X[0] / s, X[1] / s] : [0.3457, 0.3585]; }
const xyToXyz = ([x, y]) => [x / y, 1, (1 - x - y) / y];
function interp(m1, m2, w) { return m1.map((v, k) => w * v + (1 - w) * m2[k]); }
function weightFor(cct, k1, k2) {   // DNG: interpolate in 1/T between the two calibration illuminants
  if (k1 === k2) return 1;
  const w = (1 / cct - 1 / k2) / (1 / k1 - 1 / k2);
  return Math.max(0, Math.min(1, w));
}

// Camera (white-balanced, neutral = 1,1,1) -> BT.2020 linear, for a frame's neutral.
// Returns { M, cct, gains: [r,g,b] (multipliers, min 1) }.
function colorTransform(cam, neutral) {
  const n = neutral.map((v) => (v > 0 ? v : 1));
  const k1 = ILLUM_K[cam.illuminant1] || 6504, k2 = ILLUM_K[cam.illuminant2] || 2856;
  const cm1 = cam.colorMatrix1, cm2 = cam.colorMatrix2 || cam.colorMatrix1;
  // colour temperature of the neutral (DNG spec: iterate XYZ of the neutral through the interpolated ColorMatrix)
  let cct = 5003, xy = [0.3457, 0.3585];
  if (cm1 && inv3(cm1)) {
    for (let it = 0; it < 20; it++) {
      const w = weightFor(cct, k1, k2);
      const im = inv3(interp(cm1, cm2, w));
      if (!im) break;
      xy = xyzToXy(mulv(im, n));
      const c2 = Math.max(1500, Math.min(20000, xyToCct(xy[0], xy[1])));
      if (Math.abs(c2 - cct) < 0.5) { cct = c2; break; }
      cct = c2;
    }
  }
  const w = weightFor(cct, k1, k2);
  let camToXyzD50;
  const fm1 = cam.forwardMatrix1, fm2 = cam.forwardMatrix2 || cam.forwardMatrix1;
  if (fm1) camToXyzD50 = interp(fm1, fm2, w);                         // white-balanced camera -> XYZ D50
  else if (cm1) {
    // no ForwardMatrix: inverse ColorMatrix on the un-balanced camera values, adapted from the scene white to D50
    const im = inv3(interp(cm1, cm2, w));
    const toD50 = adapt(xyToXyz(xy), D50);
    camToXyzD50 = mul3(toD50, mul3(im, [n[0], 0, 0, 0, n[1], 0, 0, 0, n[2]]));
  } else camToXyzD50 = mul3(adapt(D65, D50), inv3(XYZ_TO_2020));          // nothing known: treat camera as BT.2020
  // normalise so the neutral (1,1,1) has Y = 1
  const wy = camToXyzD50[3] + camToXyzD50[4] + camToXyzD50[5];
  camToXyzD50 = camToXyzD50.map((v) => v / wy);
  const M = mul3(XYZ_TO_2020, mul3(adapt(D50, D65), camToXyzD50));
  const inv = n.map((v) => 1 / v), mn = Math.min(...inv);
  return { M, cct, xy, gains: inv.map((v) => v / mn) };
}

// ---------------------------------------------------------------- PQ
const PQ = { m1: 0.1593017578125, m2: 78.84375, c1: 0.8359375, c2: 18.8515625, c3: 18.6875 };
function pqEncode(nits) { const y = Math.pow(Math.min(1, Math.max(0, nits / 10000)), PQ.m1); return Math.pow((PQ.c1 + PQ.c2 * y) / (1 + PQ.c3 * y), PQ.m2); }
function pqDecode(v) { const p = Math.pow(Math.min(1, Math.max(0, v)), 1 / PQ.m2); return Math.pow(Math.max(p - PQ.c1, 0) / (PQ.c2 - PQ.c3 * p), 1 / PQ.m1) * 10000; }
// table: nits -> PQ signal, indexed in log2(nits) from 2^-14 to 2^14 nits (accurate to < 0.02 code)
const PQ_LUT_N = 8192, PQ_LO = -14, PQ_HI = 14;
const PQ_LUT = new Float32Array(PQ_LUT_N + 1);
for (let i = 0; i <= PQ_LUT_N; i++) PQ_LUT[i] = pqEncode(Math.pow(2, PQ_LO + (PQ_HI - PQ_LO) * i / PQ_LUT_N));
const LUT_SCALE = PQ_LUT_N / (PQ_HI - PQ_LO);
// Fast tables indexed by the bits of a 32-bit float (sign 0, exponent, top mantissa bits): no logarithm per pixel.
// The rest of the mantissa interpolates linearly. PQ: 10 mantissa bits (error < 0.1 of a 10-bit code value).
const F32 = new Float32Array(1), I32 = new Int32Array(F32.buffer);
const PQB_SHIFT = 13, PQB_FR = 1 / (1 << PQB_SHIFT);
const PQB = (() => {
  const t = new Float32Array((1 << (31 - PQB_SHIFT)) + 1);
  for (let k = 0; k < t.length; k++) { I32[0] = k << PQB_SHIFT; const v = F32[0]; t[k] = Number.isFinite(v) ? pqEncode(v) : 1; }
  return t;
})();
function pqFast(nits) {
  if (!(nits > 0)) return 0;
  if (nits >= 10000) return 1;
  F32[0] = nits;
  const b = I32[0], k = b >>> PQB_SHIFT;
  return PQB[k] + (PQB[k + 1] - PQB[k]) * ((b & ((1 << PQB_SHIFT) - 1)) * PQB_FR);
}

// ---------------------------------------------------------------- tone
// g: grade for one frame: { K (nits per scene unit), peak, knee (nits), mid (nits), contrast, shadows, highlights,
//    sat, vib, toe (nits) }
function toneCurve(L, g) {
  if (!(L > 0)) return 0;
  // dark scenes (night): mid-tones and shadows darker, bright lights keep their brightness
  // (full effect up to 2.5 stops over mid-grey, none from 4.5 stops up: lamps, signs, a lit window; the gain rises with
  // L, so the curve stays monotonic). It started at 1 stop: in a dim room, brightly lit objects (scrambled eggs under
  // the kitchen light, 1.9 stops over the room's mid-grey) were taken for lights and kept bright while everything
  // around them was darkened - twice their real contrast, glowing like neon. Lit objects now keep their real contrast.
  if (g.night && g.night < 1) {
    const l = Math.log2(L / g.mid);
    const t = l <= 2.5 ? 0 : l >= 4.5 ? 1 : ((l - 2.5) / 2) * ((l - 2.5) / 2) * (3 - (l - 2.5));
    L *= g.night + (1 - g.night) * t;
  }
  // manual shaping around mid-grey, in stops
  if (g.contrast || g.shadows || g.highlights) {
    let l = Math.log2(L / g.mid);
    if (g.contrast) l *= 1 + 0.5 * g.contrast;
    if (g.shadows && l < 0) l *= 1 - 0.35 * g.shadows;
    if (g.highlights && l > 0) l += 0.6 * g.highlights * Math.min(1, l / 3);
    L = g.mid * Math.pow(2, l);
  }
  // the automatic look: more contrast below mid-grey (the shadows deeper, mid-grey and everything above it unchanged),
  // so the picture isn't washed out
  if (g.shadowContrast && g.shadowContrast !== 1 && L < g.mid) L = g.mid * Math.pow(L / g.mid, g.shadowContrast);
  // toe: L^2 / (L + t): black stays black, noise in the deepest shadows is not lifted
  L = (L * L) / (L + g.toe);
  // shoulder: 1:1 below the knee, then smoothly toward the peak (slope 1 at the knee, never reaching it)
  if (L > g.knee) { const s = g.peak - g.knee; L = g.knee + s * (1 - Math.exp(-(L - g.knee) / s)); }
  return L;
}
// skin hue (angle of (R-Y, B-Y) in BT.2020 linear) and its protection width
const SKIN_ANGLE = Math.atan2(-0.12, 0.16), SKIN_WIDTH = 0.42;
const SKIN_C = Math.cos(SKIN_ANGLE), SKIN_S = Math.sin(SKIN_ANGLE), SKIN_COSW = Math.cos(2.2 * SKIN_WIDTH);

// tone curve as a table of the gain (out / in) indexed by float bits, built per frame for 2^-24 .. 2^24 nits
// (7 mantissa bits + linear interpolation: smooth curve, error < 0.05%)
const TB_SHIFT = 16, TB_LO = (127 - 24) << (23 - TB_SHIFT), TB_HI = (127 + 24) << (23 - TB_SHIFT);
function toneTable(g) {
  const t = new Float32Array(TB_HI - TB_LO + 2);
  for (let k = 0; k < t.length; k++) { I32[0] = (TB_LO + k) << TB_SHIFT; const L = F32[0]; t[k] = toneCurve(L, g) / L; }
  return t;
}
function toneGain(TT, v) {
  F32[0] = v;
  const b = I32[0];
  let k = (b >>> TB_SHIFT) - TB_LO;
  if (k < 0) return TT[0];
  if (k >= TT.length - 1) return TT[TT.length - 1];
  return TT[k] + (TT[k + 1] - TT[k]) * ((b & ((1 << TB_SHIFT) - 1)) / (1 << TB_SHIFT));
}

// ---------------------------------------------------------------- demosaic (Malvar-He-Cutler)
// m: Float32Array mosaic (white-balanced, 0..1), cfa: channel of each of the 4 sites (index (y&1)*2 + (x&1)), 0=R 1=G 2=B.
function demosaic(m, W, H, cfa, R, G, B) {
  const at = (x, y) => m[(y < 0 ? -y : y >= H ? 2 * H - 2 - y : y) * W + (x < 0 ? -x : x >= W ? 2 * W - 2 - x : x)];
  for (let y = 0; y < H; y++) {
    const inner = y >= 2 && y < H - 2;
    for (let x = 0; x < W; x++) {
      const i = y * W + x, c = cfa[((y & 1) << 1) | (x & 1)];
      let C, n, s, e, w, nn, ss, ee, ww, ne, nw, se, sw;
      if (inner && x >= 2 && x < W - 2) {
        C = m[i]; n = m[i - W]; s = m[i + W]; e = m[i + 1]; w = m[i - 1];
        nn = m[i - 2 * W]; ss = m[i + 2 * W]; ee = m[i + 2]; ww = m[i - 2];
        ne = m[i - W + 1]; nw = m[i - W - 1]; se = m[i + W + 1]; sw = m[i + W - 1];
      } else {
        C = at(x, y); n = at(x, y - 1); s = at(x, y + 1); e = at(x + 1, y); w = at(x - 1, y);
        nn = at(x, y - 2); ss = at(x, y + 2); ee = at(x + 2, y); ww = at(x - 2, y);
        ne = at(x + 1, y - 1); nw = at(x - 1, y - 1); se = at(x + 1, y + 1); sw = at(x - 1, y + 1);
      }
      let r, g, b;
      if (c === 1) {
        g = C;
        // which colour sits left/right of this green?
        const hc = cfa[((y & 1) << 1) | ((x + 1) & 1)];
        const hz = (5 * C + 4 * (w + e) - (ww + ee) - (nw + ne + sw + se) + 0.5 * (nn + ss)) / 8;
        const vt = (5 * C + 4 * (n + s) - (nn + ss) - (nw + ne + sw + se) + 0.5 * (ww + ee)) / 8;
        if (hc === 0) { r = hz; b = vt; } else { b = hz; r = vt; }
      } else {
        const gg = (4 * C + 2 * (n + s + e + w) - (nn + ss + ee + ww)) / 8;
        const oo = (6 * C + 2 * (ne + nw + se + sw) - 1.5 * (nn + ss + ee + ww)) / 8;
        g = gg;
        if (c === 0) { r = C; b = oo; } else { b = C; r = oo; }
      }
      R[i] = r; G[i] = g; B[i] = b;           // may be slightly negative (noise); handled after the colour matrix
    }
  }
}

// ---------------------------------------------------------------- clipped saturated lights
// A saturated light (red neon, a blue LED) clips in one channel only; left as it is, its colour turns orange /
// pale and loses saturation. The clipped channel is rebuilt from the light's own unclipped glow nearby: in
// blocks of 16 px, the ratio of that channel to the brightest other channel is measured where nothing clips
// (the higher of: the block's mean ratio, the slope along a glow - single pixels are not trusted: demosaic
// false colour at thin dark lines),
// spread over a few blocks, and used where only that channel clips. (Sensor scale = before white balance.)
// Near-white clipped areas (several channels clipped, or weak channels close to the clip) are not touched here.
const RB = 16, SAT_LO = Math.log(1.6), SAT_HI = Math.log(2.5);
function reconstructClipped(R, G, B, W, H, gains, work, RBk = RB) {
  const bw = Math.ceil(W / RBk), bh = Math.ceil(H / RBk), nb = bw * bh;
  const need = (k, n) => (work[k] && work[k].length === n ? work[k] : (work[k] = new Float32Array(n)));
  const sum = need('rcS', nb * 3), cnt = need('rcN', nb * 3), tmpS = need('rcT', nb * 3), tmpN = need('rcU', nb * 3);
  // per block and channel: sums for the mean ratio and for the slope along a glow
  // (glow over a background: c = cb + a*lc, o = ob + a*lo, so dc/do = lc/lo whatever the background adds)
  const acc = need('rcA', nb * 3 * 6);
  sum.fill(0); cnt.fill(0); acc.fill(0);
  const ig = [1 / gains[0], 1 / gains[1], 1 / gains[2]], CH = [R, G, B];
  const needB = work.rcB && work.rcB.length === nb ? work.rcB : (work.rcB = new Uint8Array(nb));
  needB.fill(0);
  let anyNeed = false;
  for (let y = 0; y < H; y++) {
    const by = (y / RBk) | 0;
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const v0 = R[i] * ig[0], v1 = G[i] * ig[1], v2 = B[i] * ig[2];
      const c = v0 >= v1 ? (v0 >= v2 ? 0 : 2) : (v1 >= v2 ? 1 : 2);
      const vc = c === 0 ? v0 : c === 1 ? v1 : v2, vo = c === 0 ? Math.max(v1, v2) : c === 1 ? Math.max(v0, v2) : Math.max(v0, v1);
      if (vc >= 0.96) { if (vo < 0.96) { anyNeed = true; needB[by * bw + ((x / RBk) | 0)] = 1; } continue; }
      if (vc < 0.03 || vc >= 0.9 || vo <= 0.002) continue;
      const k = (by * bw + ((x / RBk) | 0)) * 3 + c;
      const a = k * 6;
      acc[a]++; acc[a + 1] += vo; acc[a + 2] += vc; acc[a + 3] += vo * vo; acc[a + 4] += vo * vc; acc[a + 5] += vc * vc;
    }
  }
  if (!anyNeed) return false;
  // log of (this channel's gain / the larger gain of the other two): a ratio on the sensor's scale plus this is the
  // least it can be after white balance (on the sensor's scale green reads about 2x red / blue even on a grey)
  const satShift = [0, 1, 2].map((c) => Math.log(gains[c] / Math.max(...[0, 1, 2].filter((o) => o !== c).map((o) => gains[o]))));
  for (let k = 0; k < nb * 3; k++) {
    const a = k * 6, n = acc[a];
    if (n < 16) continue;
    const mx = acc[a + 1] / n, my = acc[a + 2] / n;
    // the block's mean ratio (an evenly coloured surface, such as sky next to its clipped part)
    if (my > 0.1 && mx > 0.004) { const lr = Math.log(my / mx); if (!cnt[k] || lr > sum[k]) sum[k] = lr; cnt[k] = 1; }
    if (!cnt[k]) continue;
    const vx = acc[a + 3] / n - mx * mx, vy = acc[a + 5] / n - my * my, cxy = acc[a + 4] / n - mx * my;
    // a clean gradient (std of the weak channel over 1% of the clip, correlation over 0.8). Noise is in both
    // channels, so the symmetric (reduced major axis) slope sqrt(var c / var o): least squares on c would be
    // pulled low by the noise in o
    if (vx > 1e-4 && vy > 0 && cxy > 0 && cxy / Math.sqrt(vx * vy) > 0.8) {
      // (only for a saturated glow: at the hard edge of a blown haze or sky the clipping channel rises much faster than
      // the others, which is not the colour of the surface - a building's top edge would turn green)
      const slope = Math.sqrt(vy / vx), ls = Math.min(Math.log(Math.max(slope, 1e-6)), Math.log(30));
      if (slope > 1 && ls + satShift[k % 3] > SAT_LO) sum[k] = Math.max(sum[k], ls);
    }
  }
  // spread into neighbouring blocks until every block that needs one has the nearest measured ratio
  // (a wide clipped band of sky takes the colour of its own unclipped part)
  const dist = need('rcD', nb * 3);
  for (let k = 0; k < nb * 3; k++) dist[k] = cnt[k] > 0 ? 0 : 99;
  // (level by level from the measured blocks: each pass only visits the blocks next to the ones filled in the pass
  // before - the same values as sweeping every block 64 times, without the sweeps)
  let front = [];
  for (let k = 0; k < nb * 3; k++) if (cnt[k] > 0) front.push(k);
  const seen = need('rcV', nb * 3); seen.fill(0);
  for (let pass = 0; pass < 64 && front.length; pass++) {
    const cand = [];
    for (const q of front) {
      const c = q % 3, bq = (q - c) / 3, qy = (bq / bw) | 0, qx = bq - qy * bw;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const yy = qy + dy, xx = qx + dx;
        if (yy < 0 || yy >= bh || xx < 0 || xx >= bw) continue;
        const k = (yy * bw + xx) * 3 + c;
        if (cnt[k] > 0 || seen[k] === pass + 1) continue;
        seen[k] = pass + 1; cand.push(k);
      }
    }
    const vals = new Float64Array(cand.length);
    for (let j = 0; j < cand.length; j++) {
      const k = cand[j], c = k % 3, bk = (k - c) / 3, by = (bk / bw) | 0, bx = bk - by * bw;
      let s2 = 0, n2 = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const yy = by + dy, xx = bx + dx;
        if (yy < 0 || yy >= bh || xx < 0 || xx >= bw) continue;
        const q = (yy * bw + xx) * 3 + c;
        if (cnt[q] > 0) { s2 += sum[q] / cnt[q]; n2++; }
      }
      vals[j] = s2 / n2;
    }
    for (let j = 0; j < cand.length; j++) { const k = cand[j]; sum[k] = vals[j]; cnt[k] = 1; dist[k] = pass + 1; }
    front = cand;
  }
  // a smooth ratio field: averaged over 5x5 blocks (twice), and interpolated between block centres per pixel, so
  // neighbouring blocks (a building's ratio here, the haze's there) don't leave 16 px patches of different colour
  // (a strongly saturated light - a red neon, a blue LED, its clipped channel 2.5x the others and more - keeps its
  // own block's ratio where that is higher: a thin tube would be averaged away)
  const lr = need('rcL', nb * 3), own = need('rcO', nb * 3);
  for (let k = 0; k < nb * 3; k++) own[k] = lr[k] = cnt[k] > 0 ? sum[k] / cnt[k] : NaN;
  for (let pass = 0; pass < 2; pass++) {
    tmpS.set(lr);
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) for (let c = 0; c < 3; c++) {
      let s2 = 0, n2 = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const yy = by + dy, xx = bx + dx;
        if (yy < 0 || yy >= bh || xx < 0 || xx >= bw) continue;
        const v = tmpS[(yy * bw + xx) * 3 + c];
        if (v === v) { s2 += v; n2++; }
      }
      if (n2) lr[(by * bw + bx) * 3 + c] = s2 / n2;
    }
  }
  const ratioAt = (x, y, c) => {
    const fx = Math.max(0, Math.min(bw - 1, (x + 0.5) / RBk - 0.5)), fy = Math.max(0, Math.min(bh - 1, (y + 0.5) / RBk - 0.5));
    const x0 = fx | 0, y0 = fy | 0, x1 = Math.min(bw - 1, x0 + 1), y1 = Math.min(bh - 1, y0 + 1), ax = fx - x0, ay = fy - y0;
    const v00 = lr[(y0 * bw + x0) * 3 + c], v01 = lr[(y0 * bw + x1) * 3 + c], v10 = lr[(y1 * bw + x0) * 3 + c], v11 = lr[(y1 * bw + x1) * 3 + c];
    let s2 = 0, w2 = 0;
    if (v00 === v00) { s2 += v00 * (1 - ax) * (1 - ay); w2 += (1 - ax) * (1 - ay); }
    if (v01 === v01) { s2 += v01 * ax * (1 - ay); w2 += ax * (1 - ay); }
    if (v10 === v10) { s2 += v10 * (1 - ax) * ay; w2 += (1 - ax) * ay; }
    if (v11 === v11) { s2 += v11 * ax * ay; w2 += ax * ay; }
    return w2 > 0 ? s2 / w2 : NaN;
  };
  let changed = false;
  // only in blocks with a clipped channel (and their neighbours)
  const todo = new Uint8Array(nb);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    if (!needB[by * bw + bx]) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const yy = by + dy, xx = bx + dx;
      if (yy >= 0 && yy < bh && xx >= 0 && xx < bw) todo[yy * bw + xx] = 1;
    }
  }
  for (let y = 0; y < H; y++) {
    const by = (y / RBk) | 0;
    for (let x = 0; x < W; x++) {
      if (!todo[by * bw + ((x / RBk) | 0)]) { x = (((x / RBk) | 0) + 1) * RBk - 1; continue; }
      const i = y * W + x;
      const v0 = R[i] * ig[0], v1 = G[i] * ig[1], v2 = B[i] * ig[2];
      const c = v0 >= v1 ? (v0 >= v2 ? 0 : 2) : (v1 >= v2 ? 1 : 2);
      const vc = c === 0 ? v0 : c === 1 ? v1 : v2, vo = c === 0 ? Math.max(v1, v2) : c === 1 ? Math.max(v0, v2) : Math.max(v0, v1);
      // only this channel clipped (the others still measure); a near-white light's ratio keeps it under the clip
      if (vc < 0.92 || vo >= 0.96 || vo <= 0) continue;
      let lrv = ratioAt(x, y, c);
      if (!(lrv === lrv)) continue;
      // a ratio carried from far away (across an area where every channel clipped, so nothing could be measured) is
      // trusted less: it fades toward no extra tint (after white balance, the clipped channel at the geometric mean of
      // the other two: a grey stays grey, a peach haze stays peach), so a building inside a blown haze keeps its own
      // pale colour instead of taking a distant block's green. Full trust within 2 blocks (32 px), none from 6.
      const dd = dist[(by * bw + ((x / RBk) | 0)) * 3 + c];
      if (dd > 2) {
        const tr = dd >= 6 ? 0 : 1 - (dd - 2) / 4;
        const oc = [0, 1, 2].filter((o) => o !== c).map((o) => Math.max(1e-6, [v0, v1, v2][o] * gains[o]));
        const wbo = Math.sqrt(oc[0] * oc[1]);
        const lrN = Math.log(Math.max(1e-6, wbo / gains[c]) / vo);
        lrv = lrN + (lrv - lrN) * tr;
      }
      // (saturation judged after white balance: on the sensor's scale green reads about 2x red / blue even on a grey,
      // so a pale haze next to a building would look like a green light; the other channel's larger gain is used, so
      // only a light that is surely saturated counts)
      const ov = own[(by * bw + ((x / RBk) | 0)) * 3 + c] + satShift[c];
      let satq = 0;
      if (ov > SAT_LO) { const q = Math.min(1, (ov - SAT_LO) / (SAT_HI - SAT_LO)); satq = q * q * (3 - 2 * q); }
      if (ov > lrv + satShift[c] && ov > SAT_LO) lrv += (ov - satShift[c] - lrv) * satq;
      // a clipped green with red or blue close to the clip too is a near-white highlight (green has the smallest gain, so
      // it clips first on anything pale: white, cream, a pale sky, bright yellow food). The ratio measured next to it is
      // not its colour there: it turned a white or a pale blue into a green patch and bright yellow eggs greenish, at full
      // size only (the Grade panel's half-size picture rarely reaches the clip, so it did not show it). The brighter the
      // other channels are next to it after white balance (40% -> 70% of the green), the more its rebuilt value goes to no extra tint (the geometric mean
      // of the other two after white balance). A saturated light keeps its ratio (a green LED has red and blue far below).
      if (c === 1) {
        const oc = [0, 2].map((o) => Math.max(1e-6, [v0, v1, v2][o] * gains[o]));
        const lrN = Math.log(Math.max(1e-6, Math.sqrt(oc[0] * oc[1]) / gains[c]) / vo);
        // how bright the brighter of red / blue is next to the clipped green, after white balance (judged there, not on
        // the sensor's scale: with a red gain of about 2, a bright yellow's red reads only half of its green on the sensor)
        const rho = Math.max(oc[0], oc[1]) / Math.max(1e-6, vc * gains[c]);
        if (lrN < lrv) { const q = Math.max(0, Math.min(1, (rho - 0.4) / 0.3)); lrv += (lrN - lrv) * q * q * (3 - 2 * q) * (1 - satq); }
      }
      const est = Math.min(16, vo * Math.exp(lrv));
      if (est <= vc) continue;
      const t = Math.min(1, (vc - 0.92) / 0.06), wgt = t * t * (3 - 2 * t);
      CH[c][i] = (vc + (est - vc) * wgt) * gains[c];
      changed = true;
    }
  }
  return changed;
}

// Light-weighted chroma smoothing: R' = Y * sum(R) / sum(Y) over a (2r+1)^2 window (same for B; G from Y).
// A dark pixel next to a bright coloured one gets that colour at its own (dark) luminance, never its brightness.
function smoothChroma(R, G, B, W, H, r, work) {
  const N = W * H;
  const need = (k) => (work[k] && work[k].length === N ? work[k] : (work[k] = new Float32Array(N)));
  const Yb = need('scY'), T1 = need('scT1'), T2 = need('scT2'), T3 = need('scT3');
  for (let i = 0; i < N; i++) { const y = LUMA[0] * R[i] + LUMA[1] * G[i] + LUMA[2] * B[i]; Yb[i] = y; }
  // horizontal box sums
  for (let y = 0; y < H; y++) {
    const o = y * W;
    let sy = 0, sr = 0, sb = 0;
    for (let x = -r; x <= r; x++) { const xx = x < 0 ? 0 : x >= W ? W - 1 : x; sy += Yb[o + xx]; sr += R[o + xx]; sb += B[o + xx]; }
    for (let x = 0; x < W; x++) {
      T1[o + x] = sy; T2[o + x] = sr; T3[o + x] = sb;
      const xa = x - r < 0 ? 0 : x - r, xb = x + r + 1 >= W ? W - 1 : x + r + 1;
      sy += Yb[o + xb] - Yb[o + xa]; sr += R[o + xb] - R[o + xa]; sb += B[o + xb] - B[o + xa];
    }
  }
  // vertical box sums, then the new colour
  for (let x = 0; x < W; x++) {
    let sy = 0, sr = 0, sb = 0;
    for (let y = -r; y <= r; y++) { const yy = (y < 0 ? 0 : y >= H ? H - 1 : y) * W + x; sy += T1[yy]; sr += T2[yy]; sb += T3[yy]; }
    for (let y = 0; y < H; y++) {
      const i = y * W + x;
      const yv = Yb[i];
      if (sy > 1e-9 && yv > 0) {
        const nr = yv * sr / sy, nb = yv * sb / sy;
        R[i] = nr; B[i] = nb; G[i] = (yv - LUMA[0] * nr - LUMA[2] * nb) / LUMA[1];
      }
      const ya = (y - r < 0 ? 0 : y - r) * W + x, yb = (y + r + 1 >= H ? H - 1 : y + r + 1) * W + x;
      sy += T1[yb] - T1[ya]; sr += T2[yb] - T2[ya]; sb += T3[yb] - T3[ya];
    }
  }
}

const CFA_MAP = { rggb: [0, 1, 1, 2], bggr: [2, 1, 1, 0], grbg: [1, 0, 2, 1], gbrg: [1, 2, 0, 1] };

// ---------------------------------------------------------------- one frame
// fp: { cfa, black[4], white, gains[3], M[9], grade (see toneCurve), sharpen, chromaDenoise }
// Returns { Y: Uint16Array W*H, U, V: Uint16Array (W/2*H/2) } limited-range 10-bit BT.2020nc PQ.
// Dehaze ("dark channel prior", He et al. 2009, the usual method behind photo editors' Dehaze).
// Haze adds a veil of scattered light (the airlight A, with its own colour: grey, peach...) on top of
// the picture, more where the scene is further away: seen = picture * t + A * (1 - t). In a clear
// picture almost every area has something dark in some colour channel (shadows, foliage, saturated
// colours); where even the darkest channel is lifted, that lift is the veil. Worked out on a grid
// of block averages in scene light (after the colour matrix and exposure, before the tone curve),
// so noise doesn't count as haze:
//   - A: the colour of the haziest blocks (the 0.5 % with the highest darkest channel), luminance
//     at least the 95 % block level, so a single white object isn't taken for it
//   - per block: darkest channel relative to A, the lowest of its 3x3 neighbours (a dark wire or
//     leaf counts for its area), smoothed (two 5x5 box passes) so there are no blotches or halos
//   - refined with a guided filter on the picture's brightness (edges stay sharp, no halos)
//   - t = 1 - amount * that; never below 0.3 (no extreme stretching of what is left)
// Half of the haze's tint is removed; per pixel, never more than 85 % of a channel.
// amount 0..0.85 (slider 0..100 %). Returns { t, A, gw, gh, bs } for bilinear sampling per pixel.
function dehazeMap(R, G, B, W, H, M, K, amount, work, cell = 1) {
  // block and filter sizes from the full-size width (multiples of 4), divided for the reduced developments (cell 2 / 4:
  // each 2x2 / 4x4 sensor cell one pixel), so the same areas are used every way
  const s2 = cell, Wf = W * s2;
  const bs = Math.max(8, 4 * Math.round(Wf / 960)) / s2, gw = Math.ceil(W / bs), gh = Math.ceil(H / bs), n = gw * gh;
  const need = (k, T, len) => (work[k] && work[k].length === len ? work[k] : (work[k] = new T(len)));
  const br = need('dhR', Float32Array, n), bg = need('dhG', Float32Array, n), bb = need('dhB', Float32Array, n);
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
    let sr = 0, sg = 0, sb = 0, c = 0;
    const y1 = Math.min(H, (by + 1) * bs), x1 = Math.min(W, (bx + 1) * bs);
    for (let y = by * bs; y < y1; y++) for (let x = bx * bs; x < x1; x++) { const i = y * W + x; sr += R[i]; sg += G[i]; sb += B[i]; c++; }
    sr /= c; sg /= c; sb /= c;
    const j = by * gw + bx;
    br[j] = (M[0] * sr + M[1] * sg + M[2] * sb) * K;
    bg[j] = (M[3] * sr + M[4] * sg + M[5] * sb) * K;
    bb[j] = (M[6] * sr + M[7] * sg + M[8] * sb) * K;
  }
  // airlight
  const dk = need('dhD', Float32Array, n), Yb = need('dhY', Float32Array, n);
  for (let j = 0; j < n; j++) { dk[j] = Math.max(0, Math.min(br[j], bg[j], bb[j])); Yb[j] = LUMA[0] * br[j] + LUMA[1] * bg[j] + LUMA[2] * bb[j]; }
  const order = Array.from({ length: n }, (_, j) => j).sort((a, b) => dk[b] - dk[a]);
  const top = Math.max(1, Math.round(n * 0.005));
  let ar = 0, ag = 0, ab = 0;
  for (let k = 0; k < top; k++) { const j = order[k]; ar += br[j]; ag += bg[j]; ab += bb[j]; }
  ar /= top; ag /= top; ab /= top;
  const ys = Float32Array.from(Yb).sort(), y95 = ys[Math.min(n - 1, Math.floor(n * 0.95))];
  const ya = LUMA[0] * ar + LUMA[1] * ag + LUMA[2] * ab;
  if (!(ya > 1e-6)) return null;
  if (ya < y95) { const k = y95 / ya; ar *= k; ag *= k; ab *= k; }
  // half of the haze's own tint is removed (all of a strong peach or orange glow would turn the rest teal)
  const yA = LUMA[0] * ar + LUMA[1] * ag + LUMA[2] * ab;
  ar = yA + (ar - yA) * 0.5; ag = yA + (ag - yA) * 0.5; ab = yA + (ab - yA) * 0.5;
  const A = [Math.max(ar, 1e-6), Math.max(ag, 1e-6), Math.max(ab, 1e-6)];
  // darkest channel relative to A, 3x3 minimum, smoothed
  for (let j = 0; j < n; j++) dk[j] = Math.max(0, Math.min(1, Math.min(br[j] / A[0], bg[j] / A[1], bb[j] / A[2])));
  const t = need('dhT', Float32Array, n), tmp = need('dhTmp', Float32Array, n);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
    let m = 1;
    for (let dy = -1; dy <= 1; dy++) { const yy = Math.min(gh - 1, Math.max(0, y + dy)); for (let dx = -1; dx <= 1; dx++) { const v = dk[yy * gw + Math.min(gw - 1, Math.max(0, x + dx))]; if (v < m) m = v; } }
    t[y * gw + x] = m;
  }
  const box = (src, dst) => {
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      let s = 0, c = 0;
      for (let dy = -2; dy <= 2; dy++) { const yy = y + dy; if (yy < 0 || yy >= gh) continue; for (let dx = -2; dx <= 2; dx++) { const xx = x + dx; if (xx < 0 || xx >= gw) continue; s += src[yy * gw + xx]; c++; } }
      dst[y * gw + x] = s / c;
    }
  };
  box(t, tmp); box(tmp, t);
  // refined at quarter resolution with a guided filter (He et al. 2010) on the picture's brightness, so the
  // haze map follows edges (horizon, branches, the edge of a screen) instead of glowing past them
  const q = Math.max(4, 4 * Math.round(Wf / 3840)) / s2, qw = Math.ceil(W / q), qh = Math.ceil(H / q), qn = qw * qh;
  const ly0 = (LUMA[0] * M[0] + LUMA[1] * M[3] + LUMA[2] * M[6]) * K, ly1 = (LUMA[0] * M[1] + LUMA[1] * M[4] + LUMA[2] * M[7]) * K, ly2 = (LUMA[0] * M[2] + LUMA[1] * M[5] + LUMA[2] * M[8]) * K;
  const I = need('dhI', Float32Array, qn), P = need('dhP', Float32Array, qn);
  for (let y = 0; y < qh; y++) for (let x = 0; x < qw; x++) {
    let s0 = 0, c = 0;
    const y1 = Math.min(H, (y + 1) * q), x1 = Math.min(W, (x + 1) * q);
    for (let yy = y * q; yy < y1; yy++) for (let xx = x * q; xx < x1; xx++) { const i = yy * W + xx; s0 += ly0 * R[i] + ly1 * G[i] + ly2 * B[i]; c++; }
    const j = y * qw + x;
    I[j] = pqFast(Math.max(0, s0 / c));
    // the block map, bilinear
    const gx = Math.min(gw - 1.001, Math.max(0, ((x + 0.5) * q) / bs - 0.5)), gy = Math.min(gh - 1.001, Math.max(0, ((y + 0.5) * q) / bs - 0.5));
    const x0 = gx | 0, y0 = gy | 0, fx = gx - x0, fy = gy - y0, k0 = y0 * gw + x0;
    P[j] = (t[k0] * (1 - fx) + t[k0 + 1] * fx) * (1 - fy) + (t[k0 + gw] * (1 - fx) + t[k0 + gw + 1] * fx) * fy;
  }
  const r = Math.max(2, Math.round(qw / 60)), eps = 2e-4;
  const boxF = (src, dst) => {   // mean over (2r+1)^2, via a summed-area table
    const S = need('dhS', Float64Array, (qw + 1) * (qh + 1));
    for (let x = 0; x <= qw; x++) S[x] = 0;
    for (let y = 0; y < qh; y++) { let row = 0; S[(y + 1) * (qw + 1)] = 0; for (let x = 0; x < qw; x++) { row += src[y * qw + x]; S[(y + 1) * (qw + 1) + x + 1] = S[y * (qw + 1) + x + 1] + row; } }
    for (let y = 0; y < qh; y++) {
      const ya = Math.max(0, y - r), yb = Math.min(qh, y + r + 1);
      for (let x = 0; x < qw; x++) {
        const xa = Math.max(0, x - r), xb = Math.min(qw, x + r + 1);
        dst[y * qw + x] = (S[yb * (qw + 1) + xb] - S[ya * (qw + 1) + xb] - S[yb * (qw + 1) + xa] + S[ya * (qw + 1) + xa]) / ((yb - ya) * (xb - xa));
      }
    }
  };
  const mI = need('dhmI', Float32Array, qn), mP = need('dhmP', Float32Array, qn), mIP = need('dhmIP', Float32Array, qn), mII = need('dhmII', Float32Array, qn), tq = need('dhTq', Float32Array, qn);
  for (let j = 0; j < qn; j++) tq[j] = I[j] * P[j];
  boxF(I, mI); boxF(P, mP); boxF(tq, mIP);
  for (let j = 0; j < qn; j++) tq[j] = I[j] * I[j];
  boxF(tq, mII);
  // a, b per pixel (into mIP, mII), then their means
  for (let j = 0; j < qn; j++) { const va = mII[j] - mI[j] * mI[j], cv = mIP[j] - mI[j] * mP[j], a2 = cv / (va + eps); mIP[j] = a2; mII[j] = mP[j] - a2 * mI[j]; }
  boxF(mIP, mI); boxF(mII, mP);
  const out = need('dhOut', Float32Array, qn);
  for (let j = 0; j < qn; j++) { const d = Math.max(0, Math.min(1, mI[j] * I[j] + mP[j])); out[j] = Math.max(0.3, 1 - amount * d); }
  return { t: out, A, gw: qw, gh: qh, bs: q };
}

function developFrame(bayer, W0, H0, fp, work = {}) {
  // fp.cell: 1 = full size; 2 / 4 = each 2x2 / 4x4 sensor cell one pixel (the reduced developments for the preview)
  const cell = fp.cell === 4 ? 4 : fp.cell === 2 || fp.half ? 2 : 1, half = cell > 1;
  const W = half ? Math.floor(W0 / (2 * cell)) * 2 : W0 & ~1, H = half ? Math.floor(H0 / (2 * cell)) * 2 : H0 & ~1, N = W * H;
  const need = (k, T, n) => (work[k] && work[k].length === n ? work[k] : (work[k] = new T(n)));
  const m = half ? null : need('m', Float32Array, N), clip = need('clip', Float32Array, N);
  const cfa = CFA_MAP[fp.cfa] || CFA_MAP.rggb;
  const white = fp.white;
  // 1. black level, white balance, clip mark
  // reduced size (import preview, Grade panel): each cell x cell block of the sensor is one pixel (the mean of its reds,
  // greens and blues) - no demosaic, 4x / 16x fewer pixels, the same colours as the full-size development (which the
  // export uses) instead of a reduced mosaic's coloured edges
  const sBl = [0, 1, 2, 3].map((k) => fp.black[k]), sSc = [0, 1, 2, 3].map((k) => 1 / (white - fp.black[k])), sG = [0, 1, 2, 3].map((k) => fp.gains[cfa[k]]);
  let anyClip = false;
  const R = need('R', Float32Array, N), G = need('G', Float32Array, N), B = need('B', Float32Array, N);
  if (half) {
    // the sites of each colour in a 2x2 Bayer cell (offsets in the mosaic); a pixel averages cell/2 x cell/2 such cells
    const sites = [0, 1, 2, 3], rS = sites.find((k) => cfa[k] === 0), bS = sites.find((k) => cfa[k] === 2), gS = sites.filter((k) => cfa[k] === 1);
    const off = (k) => (k >> 1) * W0 + (k & 1);
    const oR = off(rS), oB = off(bS), oG1 = off(gS[0]), oG2 = off(gS[1]);
    const blR = sBl[rS], blB = sBl[bS], blG1 = sBl[gS[0]], blG2 = sBl[gS[1]], scR = sSc[rS], scB = sSc[bS], scG1 = sSc[gS[0]], scG2 = sSc[gS[1]];
    const nc = cell >> 1, inv = 1 / (nc * nc);
    const gR = sG[rS] * inv, gB = sG[bS] * inv, gGh = sG[gS[0]] * 0.5 * inv;
    const ck = (v) => { if (v <= 0.88) return 0; const t = v >= 0.98 ? 1 : (v - 0.88) / 0.10; return t * t * (3 - 2 * t); };
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        let sr = 0, sb = 0, sg = 0, mv = -1;
        for (let cy = 0; cy < nc; cy++) {
          const row = (cell * y + 2 * cy) * W0;
          for (let cx = 0; cx < nc; cx++) {
            const b0 = row + cell * x + 2 * cx;
            const vr = (bayer[b0 + oR] - blR) * scR, vb = (bayer[b0 + oB] - blB) * scB;
            const v1 = (bayer[b0 + oG1] - blG1) * scG1, v2 = (bayer[b0 + oG2] - blG2) * scG2;
            sr += vr > 1 ? 1 : vr; sb += vb > 1 ? 1 : vb; sg += (v1 > 1 ? 1 : v1) + (v2 > 1 ? 1 : v2);
            const m4 = Math.max(vr, vb, v1, v2); if (m4 > mv) mv = m4;
          }
        }
        R[i] = sr * gR; B[i] = sb * gB; G[i] = sg * gGh;
        if (mv > 0.88) { clip[i] = ck(mv); anyClip = true; } else clip[i] = 0;
      }
    }
  } else {
    for (let y = 0; y < H; y++) {
      const r0 = (y & 1) << 1;
      for (let x = 0; x < W; x++) {
        const site = r0 | (x & 1);
        const v = (bayer[y * W0 + x] - sBl[site]) * sSc[site];
        const i = y * W + x;
        // negative values (noise around the black level) are kept, so noise averages out instead of lifting the blacks
        // clamped at the sensor clip before white balance, so a clipped red keeps its WB headroom (x1.6 or so);
        // near-white clipped areas (which would turn pink) are made neutral below
        m[i] = (v > 1 ? 1 : v) * sG[site];
        // how close this site is to the sensor clip (smooth from 88% to 98%)
        if (v > 0.88) { const t = Math.min(1, (v - 0.88) / 0.10); clip[i] = t * t * (3 - 2 * t); anyClip = true; } else clip[i] = 0;
      }
    }
  }
  // 3x3 max of the clip mark (two passes; one at half size, the same area), only if anything is near the clip
  if (anyClip && !half) {
    const tmp = need('ctmp', Float32Array, N);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; let q = clip[i]; if (x > 0 && clip[i - 1] > q) q = clip[i - 1]; if (x < W - 1 && clip[i + 1] > q) q = clip[i + 1]; tmp[i] = q; }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; let q = tmp[i]; if (y > 0 && tmp[i - W] > q) q = tmp[i - W]; if (y < H - 1 && tmp[i + W] > q) q = tmp[i + W]; clip[i] = q; }
  }
  // 2. demosaic (full size)
  if (!half) demosaic(m, W, H, cfa, R, G, B);
  if (anyClip) reconstructClipped(R, G, B, W, H, fp.gains, work, RB / cell);
  // 3. per pixel: neutral highlights, colour matrix, tone, colour, PQ
  // the results go back into R, G, B (each pixel only reads its own values there) - saves memory on 4K frames
  const Yp = R;
  const g = fp.grade, M = fp.M, K = g.K, peak = g.peak, sat = g.sat, vib = g.vib;
  const desatFrom = 0.72 * peak;
  const iG0 = 1 / fp.gains[0], iG1 = 1 / fp.gains[1], iG2 = 1 / fp.gains[2];
  const TT = toneTable(g);
  const W2 = W / 2, H2 = H / 2;
  // dehaze (the Grade panel's Dehaze slider): see dehazeMap below
  const DH = fp.dehaze > 0 ? dehazeMap(R, G, B, W, H, M, K, 0.85 * fp.dehaze, work, cell) : null;
  const lsum = need('lsum', Float32Array, W2 * H2 * 3); lsum.fill(0);
  let cll = 0, fallSum = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      let r = R[i], gg = G[i], b = B[i];
      // a site near the clip anywhere in the 3x3 neighbourhood: move toward neutral white
      // (toward the pixel's own brightest channel: a dark wire next to a clipped sky stays dark). Only near-white
      // pixels (weakest channel over ~1/3 of the strongest): a clipped saturated light (red neon) keeps its colour
      let cw = anyClip ? clip[i] : 0;
      if (cw > 0) {
        // (measured on the sensor's scale, before white balance: a clipped white is (1,1,1) there whatever the gains)
        const mx = Math.max(r, gg, b), r0 = r * iG0, g0 = gg * iG1, b0 = b * iG2, m0 = Math.max(r0, g0, b0);
        const sr = m0 > 0 ? Math.min(r0, g0, b0) / m0 : 0;
        const st = sr <= 0.25 ? 0 : sr >= 0.5 ? 1 : (sr - 0.25) * 4;
        cw *= st * st * (3 - 2 * st);
        // only where the other channels are near the clip too (a white sun, a lamp): where just one channel clipped
        // and the other two still measure (a peach haze, a lit wall), its value was rebuilt from them above and the
        // colour is real. (second brightest channel on the sensor's scale: 80% -> 95%)
        const s2 = r0 + g0 + b0 - m0 - Math.min(r0, g0, b0);
        const t2 = s2 <= 0.8 ? 0 : s2 >= 0.95 ? 1 : (s2 - 0.8) / 0.15;
        cw *= t2 * t2 * (3 - 2 * t2);
        if (cw > 0) { r += (mx - r) * cw; gg += (mx - gg) * cw; b += (mx - b) * cw; }
      }
      // camera -> BT.2020 linear -> scene nits
      let R2 = (M[0] * r + M[1] * gg + M[2] * b) * K;
      let G2 = (M[3] * r + M[4] * gg + M[5] * b) * K;
      let B2 = (M[6] * r + M[7] * gg + M[8] * b) * K;
      if (DH) {
        // haze model: seen = picture * t + airlight * (1 - t)  ->  picture = (seen - airlight * (1 - t)) / t
        const gx = Math.min(DH.gw - 1.001, Math.max(0, (x + 0.5) / DH.bs - 0.5)), gy = Math.min(DH.gh - 1.001, Math.max(0, (y + 0.5) / DH.bs - 0.5));
        const x0 = gx | 0, y0 = gy | 0, fx = gx - x0, fy = gy - y0, j0 = y0 * DH.gw + x0;
        const T = DH.t;
        const t = (T[j0] * (1 - fx) + T[j0 + 1] * fx) * (1 - fy) + (T[j0 + DH.gw] * (1 - fx) + T[j0 + DH.gw + 1] * fx) * fy;
        const it = 1 / t, h = 1 - t;
        // never more than 85 % of a channel taken away: dark areas next to haze keep their colour
        const sr = DH.A[0] * h, sg = DH.A[1] * h, sb = DH.A[2] * h;
        const R0 = R2, G0 = G2, B0 = B2;
        R2 = (R2 - (R2 > 0 ? Math.min(sr, 0.85 * R2) : 0)) * it;
        G2 = (G2 - (G2 > 0 ? Math.min(sg, 0.85 * G2) : 0)) * it;
        B2 = (B2 - (B2 > 0 ? Math.min(sb, 0.85 * B2) : 0)) * it;
        // colour: taking the same veil off every channel stretches a pale colour's differences, and the haze measure
        // can't tell a bright pale object (scrambled eggs, a cream wall, a white plate) from haze: such objects came out
        // neon. The dehazed colour keeps its hue (and the haze's tint is still removed), but its saturation (distance
        // from grey relative to brightness) grows at most by a third (+0.02) of what it was. The veil still comes off the
        // brightness and contrast in full.
        const Y0 = LUMA[0] * R0 + LUMA[1] * G0 + LUMA[2] * B0, Y1 = LUMA[0] * R2 + LUMA[1] * G2 + LUMA[2] * B2;
        if (Y0 > 0 && Y1 > 0) {
          const ar = R0 / Y0 - 1, ag = G0 / Y0 - 1, ab = B0 / Y0 - 1, br = R2 / Y1 - 1, bg = G2 / Y1 - 1, bb = B2 / Y1 - 1;
          const c0 = Math.sqrt(ar * ar + ag * ag + ab * ab), c1 = Math.sqrt(br * br + bg * bg + bb * bb), cmax = c0 * 1.33 + 0.02;
          if (c1 > cmax) { const k = cmax / c1; R2 = Y1 * (1 + br * k); G2 = Y1 * (1 + bg * k); B2 = Y1 * (1 + bb * k); }
        }
      }
      let Y = LUMA[0] * R2 + LUMA[1] * G2 + LUMA[2] * B2;
      if (!(Y > 0)) { R2 = G2 = B2 = Y = 0; }
      // out of the BT.2020 gamut: toward grey at the same luminance (keeps hue). Done on the 2x2 block averages
      // (chroma, below), where noise has averaged out; per pixel only extreme values are pulled in (noise in dark
      // saturated colours at high ISO is not a colour, compressing it would desaturate and shift them)
      let mn = Math.min(R2, G2, B2);
      if (mn < -Y) { const t = (2 * Y) / (Y - mn + 1e-12); R2 = Y + (R2 - Y) * t; G2 = Y + (G2 - Y) * t; B2 = Y + (B2 - Y) * t; }
      // tone on max(R,G,B)
      const mx = Math.max(R2, G2, B2);
      if (mx > 1e-9) {
        const k = toneGain(TT, mx);
        R2 *= k; G2 *= k; B2 *= k; Y *= k;
      } else { R2 = G2 = B2 = Y = 0; }
      // colour: saturation (manual) and vibrance (less saturated colours more, skin almost untouched)
      if (Y > 0) {
        let f = sat;
        if (vib) {
          const mxx = Math.max(R2, G2, B2), mnn = Math.min(R2, G2, B2);
          const s = mxx > 0 ? Math.min(1, (mxx - mnn) / mxx) : 0;
          // closeness of the hue to skin: cosine of the angle to the skin direction in the (R-Y, B-Y) plane
          const cr = R2 - Y, cb = B2 - Y, cl = Math.sqrt(cr * cr + cb * cb);
          let skin = 0;
          if (cl > 0) { const cd = (cr * SKIN_C + cb * SKIN_S) / cl; if (cd > SKIN_COSW) { const q = (cd - SKIN_COSW) / (1 - SKIN_COSW); skin = q * q * (3 - 2 * q); } }
          f *= 1 + vib * (1 - s) * (1 - s) * (1 - 0.85 * skin);
        }
        // pale highlights near the peak turn toward white; saturated lights (neon, LEDs, a red glow) keep their colour
        const top = Math.max(R2, G2, B2);
        if (top > desatFrom) {
          const s0 = (top - Math.min(R2, G2, B2)) / top;
          f *= 1 - 0.5 * Math.min(1, (top - desatFrom) / (peak - desatFrom)) * (1 - s0) * (1 - s0);
        }
        if (f !== 1) {
          R2 = Y + (R2 - Y) * f; G2 = Y + (G2 - Y) * f; B2 = Y + (B2 - Y) * f;
          mn = Math.min(R2, G2, B2);
          if (mn < -Y) { const t = (2 * Y) / (Y - mn + 1e-12); R2 = Y + (R2 - Y) * t; G2 = Y + (G2 - Y) * t; B2 = Y + (B2 - Y) * t; }
          const top2 = Math.max(R2, G2, B2);
          if (top2 > peak) { const t = (peak - Y) / (top2 - Y + 1e-12); R2 = Y + (R2 - Y) * t; G2 = Y + (G2 - Y) * t; B2 = Y + (B2 - Y) * t; }
        }
      }
      // light level (HDR10 MaxCLL / MaxFALL: brightest colour component, frame average of it)
      const top3 = R2 > G2 ? (R2 > B2 ? R2 : B2) : (G2 > B2 ? G2 : B2);
      if (top3 > cll) cll = top3;
      fallSum += top3 > 0 ? top3 : 0;
      // the final linear colour, encoded below
      R[i] = R2; G[i] = G2; B[i] = B2;
    }
  }
  // 4. chroma noise at high ISO: each pixel keeps its own luminance and takes its colour (chromaticity) from the
  // light-weighted average of its neighbourhood. Luma detail (wires, texture) is untouched; dark noisy colours stop
  // shifting (at ISO 800 a dark red's blue channel is mostly noise: -7 deg, -10% chroma without this).
  const cRad = fp.chromaRadius || 0;
  if (cRad > 0) smoothChroma(R, G, B, W, H, cRad, work);
  // PQ, BT.2020 non-constant-luminance Y'CbCr: luma per pixel; chroma from the 2x2 block's linear-light
  // average (below): averaging Cb/Cr after PQ shifts the colour of noisy dark areas (skin at night: +3 deg, +7%)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const R2 = R[i], G2 = G[i], B2 = B[i];
      const j3 = ((y >> 1) * W2 + (x >> 1)) * 3;
      lsum[j3] += R2; lsum[j3 + 1] += G2; lsum[j3 + 2] += B2;
      Yp[i] = LUMA[0] * pqFast(R2) + LUMA[1] * pqFast(G2) + LUMA[2] * pqFast(B2);
    }
  }
  // 4b. 4:2:0 chroma: the 2x2 block's linear-light average -> gamut -> PQ -> Cb/Cr (optional extra smoothing of
  // chroma noise at high ISO)
  const cU = need('cU', Float32Array, W2 * H2), cV = need('cV', Float32Array, W2 * H2);
  for (let j = 0; j < W2 * H2; j++) {
    let lr = lsum[j * 3] * 0.25, lg = lsum[j * 3 + 1] * 0.25, lb = lsum[j * 3 + 2] * 0.25;
    // the block's colour into the BT.2020 gamut: toward its grey at the same luminance (keeps hue)
    const ly = LUMA[0] * lr + LUMA[1] * lg + LUMA[2] * lb, lm = Math.min(lr, lg, lb);
    if (lm < 0) { if (ly > 0) { const t = ly / (ly - lm); lr = ly + (lr - ly) * t; lg = ly + (lg - ly) * t; lb = ly + (lb - ly) * t; } else lr = lg = lb = 0; }
    const rp = pqFast(lr), gp = pqFast(lg), bp = pqFast(lb);
    const yp = LUMA[0] * rp + LUMA[1] * gp + LUMA[2] * bp;
    cU[j] = (bp - yp) / 1.8814; cV[j] = (rp - yp) / 1.4746;
  }
  const dn = fp.chromaDenoise || 0;
  if (dn > 0) {
    const tU = need('tU', Float32Array, W2 * H2), tV = need('tV', Float32Array, W2 * H2);
    tU.set(cU); tV.set(cV);
    for (let y = 1; y < H2 - 1; y++) for (let x = 1; x < W2 - 1; x++) {
      const j = y * W2 + x;
      cU[j] = tU[j] * (1 - dn) + dn * (tU[j] + tU[j - 1] + tU[j + 1] + tU[j - W2] + tU[j + W2]) / 5;
      cV[j] = tV[j] * (1 - dn) + dn * (tV[j] + tV[j - 1] + tV[j + 1] + tV[j - W2] + tV[j + W2]) / 5;
    }
  }
  // 5. sharpen luma (unsharp on PQ luma, only above the noise)
  const out = { W, H, Y: new Uint16Array(N), U: new Uint16Array(N / 4), V: new Uint16Array(N / 4), cll, fall: fallSum / N };
  const amt = fp.sharpen || 0, thr = fp.sharpenThreshold || 0.004;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      let v = Yp[i];
      if (amt > 0 && x > 0 && y > 0 && x < W - 1 && y < H - 1) {
        const a0 = Yp[i - 1], a1 = Yp[i + 1], a2 = Yp[i - W], a3 = Yp[i + W], a4 = Yp[i - W - 1], a5 = Yp[i - W + 1], a6 = Yp[i + W - 1], a7 = Yp[i + W + 1];
        const blur = (4 * v + 2 * (a0 + a1 + a2 + a3) + a4 + a5 + a6 + a7) / 16;
        let d = v - blur;
        const ad = Math.abs(d);
        if (ad > thr) {
          d = d > 0 ? d - thr : d + thr;
          // no halos: the sharpened value stays within its 3x3 neighbourhood (a wire next to the sky gets no bright
          // rim above the sky, which could also pass the peak)
          const lo = Math.min(v, a0, a1, a2, a3, a4, a5, a6, a7), hi = Math.max(v, a0, a1, a2, a3, a4, a5, a6, a7);
          v += amt * d;
          if (v > hi) v = hi; else if (v < lo) v = lo;
        }
      }
      const q = Math.round(64 + 876 * v);
      out.Y[i] = q < 4 ? 4 : q > 1019 ? 1019 : q;
    }
  }
  // 6. the block's chroma is limited so that no pixel of the block decodes brighter than the peak in any channel
  // (a dark pixel next to a bright one, such as a wire against the sky, would otherwise overshoot)
  const pMax = pqEncode(peak);
  const GR = (LUMA[0] * 1.4746) / LUMA[1], GB = (LUMA[2] * 1.8814) / LUMA[1];
  for (let by = 0; by < H2; by++) for (let bx = 0; bx < W2; bx++) {
    const j = by * W2 + bx;
    let cb = cU[j], cr = cV[j];
    // decoded channel = Y' + s * k for each pixel: R' k = 1.4746 cr, B' k = 1.8814 cb, G' k = -(GR cr + GB cb)
    const kmax = Math.max(1.4746 * cr, 1.8814 * cb, -(GR * cr + GB * cb));
    if (kmax > 0) {
      const i0 = 2 * by * W + 2 * bx;
      const ymax = Math.max(out.Y[i0], out.Y[i0 + 1], out.Y[i0 + W], out.Y[i0 + W + 1]);
      const room = pMax - (ymax - 64) / 876;
      if (room < kmax) { const sc = room > 0 ? room / kmax : 0; cb *= sc; cr *= sc; }
    }
    const qu = Math.round(512 + 896 * cb), qv = Math.round(512 + 896 * cr);
    out.U[j] = qu < 4 ? 4 : qu > 1019 ? 1019 : qu;
    out.V[j] = qv < 4 ? 4 : qv > 1019 ? 1019 : qv;
  }
  return out;
}

// ---------------------------------------------------------------- analysis (fast, half resolution)
// Scene luminance statistics of one frame (before exposure): 2x2 Bayer cells -> RGB -> BT.2020 Y,
// every `step`th cell. Y = 1 is a neutral at the sensor clip.
function analyzeFrame(bayer, W0, H0, fp, step = 2) {
  const cfa = CFA_MAP[fp.cfa] || CFA_MAP.rggb;
  const M = fp.M, white = fp.white;
  const NB = 256, lo = -18, hi = 2;          // histogram of log2(Y)
  const hist = new Float64Array(NB), histM = new Float64Array(NB);   // log2(Y) and log2(max(R,G,B))
  let logSum = 0, n = 0, clipped = 0, maxY = 0;
  for (let y = 0; y + 1 < H0; y += 2 * step) for (let x = 0; x + 1 < W0; x += 2 * step) {
    const v = [0, 0, 0], cnt = [0, 0, 0];
    let clipCell = false;
    for (let s = 0; s < 4; s++) {
      const yy = y + (s >> 1), xx = x + (s & 1), c = cfa[s];
      const raw = bayer[yy * W0 + xx], bl = fp.black[s];
      const t = (raw - bl) / (white - bl);
      if (t > 0.97) clipCell = true;
      v[c] += Math.max(0, t); cnt[c]++;
    }
    let r = Math.min(1, v[0] / cnt[0] * fp.gains[0]), g = Math.min(1, v[1] / cnt[1] * fp.gains[1]), b = Math.min(1, v[2] / cnt[2] * fp.gains[2]);
    if (clipCell) { r = g = b = Math.max(r, g, b, 1); clipped++; }
    const R2 = M[0] * r + M[1] * g + M[2] * b, G2 = M[3] * r + M[4] * g + M[5] * b, B2 = M[6] * r + M[7] * g + M[8] * b;
    const Y = Math.max(0, LUMA[0] * R2 + LUMA[1] * G2 + LUMA[2] * B2);
    const l = Math.log2(Y + 1e-6);
    logSum += l; n++;
    hist[Math.max(0, Math.min(NB - 1, Math.floor((l - lo) / (hi - lo) * NB)))]++;
    const lm = Math.log2(Math.max(Y, R2, G2, B2) + 1e-6);
    histM[Math.max(0, Math.min(NB - 1, Math.floor((lm - lo) / (hi - lo) * NB)))]++;
    if (Y > maxY) maxY = Y;
  }
  const pctOf = (hh, p) => { let acc = 0; const tgt = p * n; for (let k = 0; k < NB; k++) { acc += hh[k]; if (acc >= tgt) return Math.pow(2, lo + (k + 0.5) * (hi - lo) / NB); } return Math.pow(2, hi); };
  const pct = (p) => pctOf(hist, p);
  // share of the frame darker than v (a dark room around a bright screen, the black around a stage)
  const fracBelow = (hh, v) => { const lv = Math.log2(v + 1e-6), kmax = Math.floor((lv - lo) / (hi - lo) * NB); let acc = 0; for (let k = 0; k < Math.min(NB, kmax); k++) acc += hh[k]; return n ? acc / n : 0; };
  // trimmed log-average: without the darkest and brightest 5%
  let acc = 0, ts = 0, tn = 0;
  for (let k = 0; k < NB; k++) {
    const a0 = acc, a1 = acc + hist[k]; acc = a1;
    const w = Math.max(0, Math.min(a1, 0.95 * n) - Math.max(a0, 0.05 * n));
    if (w > 0) { ts += w * (lo + (k + 0.5) * (hi - lo) / NB); tn += w; }
  }
  return { key: Math.pow(2, logSum / Math.max(1, n)), keyTrim: tn ? Math.pow(2, ts / tn) : Math.pow(2, logSum / Math.max(1, n)), p01: pct(0.001), p05: pct(0.005), p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), p999: pct(0.999), m95: pctOf(histM, 0.95), m90: pctOf(histM, 0.90), dark6: fracBelow(hist, pctOf(hist, 0.90) / 64), maxY, clipped: clipped / Math.max(1, n) };
}

module.exports = { reconstructClipped,  colorTransform, developFrame, analyzeFrame, toneCurve, pqEncode, pqDecode, pqFast, demosaic, inv3, mul3, mulv, adapt, XYZ_TO_2020, LUMA, CFA_MAP, SKIN_ANGLE, D50, D65 };
