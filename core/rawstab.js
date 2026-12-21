'use strict';
// Stabilization of MotionCam RAW clips from the phone's gyroscope (newer .mcraw files record it).
//
// 1. Picture motion: every frame gets a small grey thumbnail (from the sensor's green sites); between
//    consecutive frames, 9 blocks are matched (coarse to fine, sub-pixel) and a shift + rotation is fitted
//    (moving subjects are dropped as outliers).
// 2. Calibration: which gyro axis turns the picture sideways, up/down and around, their signs, the lens's
//    focal length in pixels, the gyro's time offset and the OIS lens shift (when recorded) are not written
//    in the file and differ between phones, so they are fitted to the picture motion. A gyro that does not
//    match the picture is not used (the clip is left as it is, and the reason is shown).
// 3. Path: the camera's path (shift x/y and rotation, from the gyro) is smoothed over time; each frame is
//    moved by (smooth - real). The picture is cropped (CROP of each side's length is kept) so the moved
//    frame always fills it; where a correction would need more than the crop allows, it is reduced smoothly.
// 4. The developed frame is warped (bilinear, Y and chroma) and cropped: the clip gets a smaller size.
// Not corrected: rolling-shutter wobble (fast shakes bend straight lines slightly), lens distortion.

const THUMB_W = 512;

// ---------------------------------------------------------------- thumbnails (in the worker)
// Bayer frame -> 8-bit grey thumbnail THUMB_W wide (sqrt of the green sites' mean; same layout as the frame)
function thumb(bayer, W, H, cfa, black, white) {
  const tw = THUMB_W, th = Math.max(8, Math.round(THUMB_W * H / W));
  const out = new Uint8Array(tw * th);
  const bx = W / tw, by = H / th;
  const gs = [];
  for (let s = 0; s < 4; s++) if (cfa[s] === 1) gs.push(s);
  const inv = 1 / Math.max(1, white - black);
  for (let ty = 0; ty < th; ty++) {
    const y0 = Math.floor(ty * by) & ~1, y1 = Math.min(H, Math.floor((ty + 1) * by)) & ~1;
    for (let tx = 0; tx < tw; tx++) {
      const x0 = Math.floor(tx * bx) & ~1, x1 = Math.min(W, Math.floor((tx + 1) * bx)) & ~1;
      let sum = 0, n = 0;
      for (let y = y0; y < Math.max(y0 + 2, y1); y += 2) for (let x = x0; x < Math.max(x0 + 2, x1); x += 2) {
        for (const s of gs) { sum += bayer[(y + (s >> 1)) * W + x + (s & 1)]; n++; }
      }
      const v = n ? Math.max(0, (sum / n - black) * inv) : 0;
      out[ty * tw + tx] = Math.min(255, Math.round(Math.sqrt(Math.min(1, v)) * 255));
    }
  }
  return { tw, th, data: out };
}

// ---------------------------------------------------------------- picture motion between two thumbnails
function down2(a, w, h) {
  const w2 = w >> 1, h2 = h >> 1, o = new Float32Array(w2 * h2);
  for (let y = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
    const i = 2 * y * w + 2 * x;
    o[y * w2 + x] = (a[i] + a[i + 1] + a[i + w] + a[i + w + 1]) * 0.25;
  }
  return o;
}
// zero-mean SAD of block (bx,by,bw,bh) of A against B shifted by (dx,dy)
function sad(A, B, w, h, bx, by, bw, bh, dx, dy, mA, sq) {
  let mB = 0, n = 0;
  for (let y = by; y < by + bh; y += 2) for (let x = bx; x < bx + bw; x += 2) { const yy = y + dy, xx = x + dx; if (yy < 0 || yy >= h || xx < 0 || xx >= w) return Infinity; mB += B[yy * w + xx]; n++; }
  mB /= n;
  let s = 0;
  if (sq) { for (let y = by; y < by + bh; y++) for (let x = bx; x < bx + bw; x++) { const d = (A[y * w + x] - mA) - (B[(y + dy) * w + x + dx] - mB); s += d * d; } return s; }
  for (let y = by; y < by + bh; y += 2) for (let x = bx; x < bx + bw; x += 2) s += Math.abs((A[y * w + x] - mA) - (B[(y + dy) * w + x + dx] - mB));
  return s / n;
}
function blockMean(A, w, bx, by, bw, bh) { let m = 0, n = 0; for (let y = by; y < by + bh; y += 2) for (let x = bx; x < bx + bw; x += 2) { m += A[y * w + x]; n++; } return m / n; }
// best shift of a block in a search window; returns { dx, dy, cost, sharp } (sub-pixel, parabola fit)
function search(A, B, w, h, bx, by, bw, bh, cx, cy, r, sq = false) {
  const mA = blockMean(A, w, bx, by, bw, bh);
  let best = Infinity, bdx = cx, bdy = cy;
  const cost = new Map();
  for (let dy = cy - r; dy <= cy + r; dy++) for (let dx = cx - r; dx <= cx + r; dx++) {
    const c = sad(A, B, w, h, bx, by, bw, bh, dx, dy, mA, sq);
    cost.set(dx + ',' + dy, c);
    if (c < best) { best = c; bdx = dx; bdy = dy; }
  }
  const g = (dx, dy) => { const k = dx + ',' + dy; return cost.has(k) ? cost.get(k) : sad(A, B, w, h, bx, by, bw, bh, dx, dy, mA, sq); };
  const par = (a, b, c) => { const d = a - 2 * b + c; return d > 1e-9 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / d)) : 0; };
  const cxm = g(bdx - 1, bdy), cxp = g(bdx + 1, bdy), cym = g(bdx, bdy - 1), cyp = g(bdx, bdy + 1);
  const fx = Number.isFinite(cxm + cxp) ? par(cxm, best, cxp) : 0, fy = Number.isFinite(cym + cyp) ? par(cym, best, cyp) : 0;
  // match quality: how much better the best position is than the typical one in the window (a flat block, or one
  // with only lines in one direction, matches almost everywhere)
  const all = [...cost.values()].filter(Number.isFinite).sort((a, b) => a - b);
  const med = all.length ? all[all.length >> 1] : best;
  const quality = med > 1e-9 ? (med - best) / med : 0;
  return { dx: bdx + fx, dy: bdy + fy, ix: bdx, iy: bdy, cost: best, quality };
}
// Motion of the picture content from thumbnail a to b: { dx, dy, rot (rad), ok, n } in thumbnail pixels
function motion(a, b, tw, th) {
  const A0 = Float32Array.from(a), B0 = Float32Array.from(b);
  const A1 = down2(A0, tw, th), B1 = down2(B0, tw, th), w1 = tw >> 1, h1 = th >> 1;
  const bw = Math.round(tw / 6) & ~1, bh = Math.round(th / 6) & ~1;
  const vecs = [];
  for (const fy of [0.2, 0.5, 0.8]) for (const fx of [0.2, 0.5, 0.8]) {
    const bx0 = Math.round(fx * tw - bw / 2), by0 = Math.round(fy * th - bh / 2);
    // coarse: half size, +-14 (= +-28 thumbnail px)
    const c = search(A1, B1, w1, h1, bx0 >> 1, by0 >> 1, bw >> 1, bh >> 1, 0, 0, 14);
    if (!Number.isFinite(c.cost) || c.quality < 0.3) continue;
    const f = search(A0, B0, tw, th, bx0, by0, bw, bh, 2 * c.ix, 2 * c.iy, 2, true);
    if (!Number.isFinite(f.cost)) continue;
    vecs.push({ x: bx0 + bw / 2 - tw / 2, y: by0 + bh / 2 - th / 2, u: f.dx, v: f.dy });
  }
  // fit u = tx - r*y, v = ty + r*x (least squares), drop outliers (moving subjects), fit again
  const fit = (vs) => {
    if (vs.length < 3) return null;
    let n = vs.length, su = 0, sv = 0, sx = 0, sy = 0;
    for (const p of vs) { su += p.u; sv += p.v; sx += p.x; sy += p.y; }
    const mx = sx / n, my = sy / n, mu = su / n, mv = sv / n;
    let num = 0, den = 0;
    for (const p of vs) { const X = p.x - mx, Y = p.y - my; num += X * (p.v - mv) - Y * (p.u - mu); den += X * X + Y * Y; }
    const r = den > 0 ? num / den : 0;
    const tx = mu + r * my, ty = mv - r * mx;
    const res = vs.map((p) => Math.hypot(p.u - (tx - r * p.y), p.v - (ty + r * p.x)));
    return { tx, ty, r, res };
  };
  if (vecs.length < 3) return { dx: 0, dy: 0, rot: 0, ok: false, n: vecs.length };
  // blocks far from the median shift are dropped first (a block with only horizontal lines can slide sideways),
  // then the shift + rotation fit, then outliers of that fit
  const mu = median(vecs.map((p) => p.u)), mv = median(vecs.map((p) => p.v));
  let keep = vecs.filter((p) => Math.hypot(p.u - mu, p.v - mv) <= Math.max(1.5, 0.15 * Math.hypot(mu, mv) + 1.5));
  let F = fit(keep);
  if (!F) return { dx: mu, dy: mv, rot: 0, ok: false, n: keep.length };
  const k2 = keep.filter((_, k) => F.res[k] <= Math.max(0.6, 2.5 * median(F.res)));
  if (k2.length >= 3 && k2.length < keep.length) { keep = k2; F = fit(keep) || F; }
  return { dx: F.tx, dy: F.ty, rot: F.r, ok: keep.length >= 4, n: keep.length };
}
function median(a) { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; }

// ---------------------------------------------------------------- gyro integration
// cumulative angle per axis at the sample times (trapezoid), interpolated at any time
function integrator(gyro) {
  const n = gyro.length, T = new Float64Array(n), C = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  for (let k = 0; k < n; k++) {
    T[k] = gyro[k].t / 1e9;
    if (k) {
      const dt = T[k] - T[k - 1];
      C[0][k] = C[0][k - 1] + 0.5 * (gyro[k].x + gyro[k - 1].x) * dt;
      C[1][k] = C[1][k - 1] + 0.5 * (gyro[k].y + gyro[k - 1].y) * dt;
      C[2][k] = C[2][k - 1] + 0.5 * (gyro[k].z + gyro[k - 1].z) * dt;
    }
  }
  let hint = 0;
  return (t) => {   // t in seconds -> [ax, ay, az]
    if (t <= T[0]) return [C[0][0], C[1][0], C[2][0]];
    if (t >= T[n - 1]) return [C[0][n - 1], C[1][n - 1], C[2][n - 1]];
    let k = Math.min(Math.max(1, hint), n - 1);
    while (k < n - 1 && T[k] < t) k++;
    while (k > 1 && T[k - 1] > t) k--;
    hint = k;
    const f = (t - T[k - 1]) / (T[k] - T[k - 1]);
    return [0, 1, 2].map((a) => C[a][k - 1] + (C[a][k] - C[a][k - 1]) * f);
  };
}
function oisAt(ois) {
  if (!ois || ois.length < 2) return null;
  const T = ois.map((s) => s.t / 1e9);
  let hint = 1;
  return (t) => {
    if (t <= T[0]) return [ois[0].x, ois[0].y];
    if (t >= T[T.length - 1]) return [ois[ois.length - 1].x, ois[ois.length - 1].y];
    let k = Math.max(1, hint);
    while (k < T.length - 1 && T[k] < t) k++;
    while (k > 1 && T[k - 1] > t) k--;
    hint = k;
    const f = (t - T[k - 1]) / (T[k] - T[k - 1]);
    return [ois[k - 1].x + (ois[k].x - ois[k - 1].x) * f, ois[k - 1].y + (ois[k].y - ois[k - 1].y) * f];
  };
}

// ---------------------------------------------------------------- calibration
const PERMS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];   // [x axis, y axis, roll axis]
// moves: [{ i (frame k -> k+1), dx, dy, rot }] in full-size pixels; times: frame times (s)
function calibrate(moves, times, gyro, ois, W) {
  const good0 = moves.filter((m) => m.ok);
  if (good0.length < 8) return { ok: false, reason: 'too few frames where the picture motion could be measured' };
  // Matched on the quick part of the motion only (both the picture's and the gyro's, minus their +-0.2 s average):
  // hand shake is quick, while what moves slowly in the picture may not be the camera at all - a film's own camera
  // move on a cinema screen or TV, a drifting subject - and would hide the shake. (The stabilization itself then
  // uses the whole gyro motion.)
  const HP = 0.2;
  const tg = good0.map((m) => 0.5 * (times[m.i] + times[m.i + 1]));
  const hp = (vals) => vals.map((v, k) => {
    const out = v.slice(), sum = new Array(v.length).fill(0);
    let n = 0;
    for (let q = 0; q < vals.length; q++) if (Math.abs(tg[q] - tg[k]) <= HP) { n++; for (let c = 0; c < v.length; c++) sum[c] += vals[q][c]; }
    for (let c = 0; c < v.length; c++) out[c] = v[c] - sum[c] / n;
    return out;
  });
  const pm = hp(good0.map((m) => [m.dx, m.dy, m.rot]));
  const good = good0.map((m, k) => ({ i: m.i, dx: pm[k][0], dy: pm[k][1], rot: pm[k][2] }));
  const energy = good.reduce((s, m) => s + m.dx * m.dx + m.dy * m.dy, 0);
  const rms = Math.sqrt(energy / good.length);
  if (rms < 0.15 * W / 1000) return { ok: true, still: true, rms, reason: 'the camera hardly moved (nothing to stabilize)' };
  const I = integrator(gyro), O = oisAt(ois);
  const evalTau = (tau) => {
    const d = hp(good.map((m) => { const a = I(times[m.i] + tau), b = I(times[m.i + 1] + tau); return [b[0] - a[0], b[1] - a[1], b[2] - a[2]]; }));
    const od = O ? hp(good.map((m) => { const a = O(times[m.i] + tau), b = O(times[m.i + 1] + tau); return [b[0] - a[0], b[1] - a[1]]; })) : null;
    let best = null;
    for (const p of PERMS) for (let sg = 0; sg < 8; sg++) {
      const s1 = sg & 1 ? -1 : 1, s2 = sg & 2 ? -1 : 1, s3 = sg & 4 ? -1 : 1;
      // translation: m = f * s * delta (+ k * ois), shared f (and k)
      const oisModes = od ? [[0, 1, 1], [0, 1, -1], [1, 0, 1], [1, 0, -1]] : [null];
      for (const om of oisModes) {
        let a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0;
        for (let k = 0; k < good.length; k++) {
          const gx = s1 * d[k][p[0]], gy = s2 * d[k][p[1]];
          a11 += gx * gx + gy * gy; b1 += good[k].dx * gx + good[k].dy * gy;
          if (om) { const ox = om[2] * od[k][om[0]], oy = om[2] * od[k][om[1]]; a12 += gx * ox + gy * oy; a22 += ox * ox + oy * oy; b2 += good[k].dx * ox + good[k].dy * oy; }
        }
        let f, kk = 0;
        if (om && a22 > 1e-9) { const det = a11 * a22 - a12 * a12; if (Math.abs(det) < 1e-12) continue; f = (b1 * a22 - b2 * a12) / det; kk = (a11 * b2 - a12 * b1) / det; } else f = a11 > 1e-12 ? b1 / a11 : 0;
        if (!(f > 0.3 * W && f < 4 * W)) continue;      // focal length must be plausible (wide to tele)
        if (om && !(kk > 0)) continue;
        let rxy = 0, rr = 0;
        for (let k = 0; k < good.length; k++) {
          let px = f * s1 * d[k][p[0]], py = f * s2 * d[k][p[1]];
          if (om) { px += kk * om[2] * od[k][om[0]]; py += kk * om[2] * od[k][om[1]]; }
          rxy += (good[k].dx - px) ** 2 + (good[k].dy - py) ** 2;
          rr += ((good[k].rot - s3 * d[k][p[2]]) * W / 2) ** 2;
        }
        const tot = rxy + rr;
        if (!best || tot < best.tot) best = { tot, rxy, rr, perm: p, signs: [s1, s2, s3], f, ois: om ? { mode: om, k: kk } : null };
      }
    }
    return best;
  };
  let bestT = null;
  for (let tau = -0.1; tau <= 0.1001; tau += 0.004) { const b = evalTau(tau); if (b && (!bestT || b.tot < bestT.tot)) bestT = { ...b, tau }; }
  if (!bestT) return { ok: false, reason: 'the motion data does not match the picture at all' };
  for (let tau = bestT.tau - 0.004; tau <= bestT.tau + 0.0041; tau += 0.0005) { const b = evalTau(tau); if (b && b.tot < bestT.tot) bestT = { ...b, tau }; }
  const r2 = 1 - bestT.rxy / Math.max(1e-9, energy);
  const res = { ok: r2 >= 0.5, r2, rms, tau: bestT.tau, perm: bestT.perm, signs: bestT.signs, f: bestT.f, ois: bestT.ois, frames: good.length };
  if (!res.ok) res.reason = `the motion data does not match the picture well enough (fit ${r2.toFixed(2)})`;
  return res;
}

// ---------------------------------------------------------------- path, smoothing, crop
// Gaussian-weighted local straight-line fit: smooths shake, but follows a steady pan exactly (also at the clip's
// start and end, where a plain average would bend it)
function gaussSmooth(vals, times, sigma) {
  const n = vals.length, out = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    let sw = 0, st = 0, sv = 0, stt = 0, stv = 0;
    for (let j = 0; j < n; j++) {
      const dt = times[j] - times[k];
      if (Math.abs(dt) > 3 * sigma) continue;
      const q = Math.exp(-0.5 * (dt / sigma) ** 2);
      sw += q; st += q * dt; sv += q * vals[j]; stt += q * dt * dt; stv += q * dt * vals[j];
    }
    const det = sw * stt - st * st;
    out[k] = det > 1e-12 ? (sv * stt - st * stv) / det : sv / sw;
  }
  return out;
}
// does the crop window (cw x ch, centred), moved by (cx, cy, r), stay inside the W x H frame?
function fits(cx, cy, r, cw, ch, W, H) {
  const c = Math.cos(r), s = Math.sin(r);
  for (const [u, v] of [[-cw / 2, -ch / 2], [cw / 2, -ch / 2], [cw / 2, ch / 2], [-cw / 2, ch / 2]]) {
    // source = Rot(-r) (q - c)
    const qx = u - cx, qy = v - cy;
    const sx = c * qx + s * qy, sy = -s * qx + c * qy;
    if (Math.abs(sx) > W / 2 - 1 || Math.abs(sy) > H / 2 - 1) return false;
  }
  return true;
}
// -> { ok, outW, outH, tf: [{ cx, cy, r }] per frame (full-size pixels / rad), info }
function plan({ times, gyro, ois, cal, W, H, crop = 0.9, smooth = 0.5 }) {
  const n = times.length;
  const cw = Math.max(16, Math.round(W * crop / 2) * 2), ch = Math.max(16, Math.round(H * crop / 2) * 2);
  const I = integrator(gyro), O = oisAt(ois);
  const P = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
  for (let k = 0; k < n; k++) {
    const a = I(times[k] + cal.tau);
    let px = cal.f * cal.signs[0] * a[cal.perm[0]], py = cal.f * cal.signs[1] * a[cal.perm[1]];
    if (cal.ois && O) { const o = O(times[k] + cal.tau), m = cal.ois.mode; px += cal.ois.k * m[2] * o[m[0]]; py += cal.ois.k * m[2] * o[m[1]]; }
    P[0][k] = px; P[1][k] = py; P[2][k] = cal.signs[2] * a[cal.perm[2]];
  }
  const S = P.map((p) => gaussSmooth(p, times, smooth));
  // correction = smooth - real, reduced where the crop would not be filled
  const corr = [0, 1, 2].map((a) => Float64Array.from(S[a], (v, k) => v - P[a][k]));
  const alpha = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    if (fits(corr[0][k], corr[1][k], corr[2][k], cw, ch, W, H)) { alpha[k] = 1; continue; }
    let lo = 0, hi = 1;
    for (let it = 0; it < 14; it++) { const m = (lo + hi) / 2; if (fits(m * corr[0][k], m * corr[1][k], m * corr[2][k], cw, ch, W, H)) lo = m; else hi = m; }
    alpha[k] = lo;
  }
  // reductions spread smoothly (min over +-0.2 s, then a light smoothing) so the correction never jumps
  const amin = Float64Array.from(alpha, (_, k) => { let m = 1; for (let j = 0; j < n; j++) if (Math.abs(times[j] - times[k]) <= 0.2) m = Math.min(m, alpha[j]); return m; });
  const asm = gaussSmooth(amin, times, 0.1);
  let limited = 0;
  const tf = [];
  for (let k = 0; k < n; k++) {
    let a = Math.min(asm[k], 1);
    if (!fits(a * corr[0][k], a * corr[1][k], a * corr[2][k], cw, ch, W, H)) a = alpha[k];
    if (a < 0.999) limited++;
    tf.push({ cx: a * corr[0][k], cy: a * corr[1][k], r: a * corr[2][k] });
  }
  return { ok: true, outW: cw, outH: ch, tf, info: { limitedFrames: limited, crop } };
}

// ---------------------------------------------------------------- warp (in the worker)
// o: developed frame { W, H, Y, U, V } -> the moved + cropped frame (ow x oh). tf: { cx, cy, r } in o's pixels.
function warp(o, tf, ow, oh) {
  const W = o.W, H = o.H, c = Math.cos(tf.r), s = Math.sin(tf.r);
  const Y = new Uint16Array(ow * oh), U = new Uint16Array((ow >> 1) * (oh >> 1)), V = new Uint16Array((ow >> 1) * (oh >> 1));
  const plane = (src, sw, sh, dst, dw, dh, scale) => {
    const cx = tf.cx * scale, cy = tf.cy * scale;
    for (let y = 0; y < dh; y++) {
      const qy = (y + 0.5) - dh / 2 - cy;
      for (let x = 0; x < dw; x++) {
        const qx = (x + 0.5) - dw / 2 - cx;
        let fx = c * qx + s * qy + sw / 2 - 0.5, fy = -s * qx + c * qy + sh / 2 - 0.5;
        if (fx < 0) fx = 0; else if (fx > sw - 1.001) fx = sw - 1.001;
        if (fy < 0) fy = 0; else if (fy > sh - 1.001) fy = sh - 1.001;
        const x0 = fx | 0, y0 = fy | 0, ax = fx - x0, ay = fy - y0, i = y0 * sw + x0;
        dst[y * dw + x] = Math.round((src[i] * (1 - ax) + src[i + 1] * ax) * (1 - ay) + (src[i + sw] * (1 - ax) + src[i + sw + 1] * ax) * ay);
      }
    }
  };
  plane(o.Y, W, H, Y, ow, oh, 1);
  plane(o.U, W >> 1, H >> 1, U, ow >> 1, oh >> 1, 0.5);
  plane(o.V, W >> 1, H >> 1, V, ow >> 1, oh >> 1, 0.5);
  return { W: ow, H: oh, Y, U, V };
}

module.exports = { thumb, motion, calibrate, plan, warp, fits, integrator, THUMB_W };
