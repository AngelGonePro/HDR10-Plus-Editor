(function (root) {
'use strict';
// Pure helpers shared by the UI (via preload) and the export pipeline.
// Frames are source-frame indexes in presentation order.
// Boxes are normalised to the displayed (upright) frame: {x, y, w, h} in 0..1.

function mergeRanges(ranges) {
  const r = ranges.map(([a, b]) => [Math.min(a, b), Math.max(a, b)]).sort((p, q) => p[0] - q[0]);
  const out = [];
  for (const [a, b] of r) {
    if (out.length && a <= out[out.length - 1][1] + 1) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    else out.push([a, b]);
  }
  return out;
}

// removed ranges -> kept ranges within [0, n-1]
function keepRanges(n, removed) {
  const rem = mergeRanges((removed || []).map(([a, b]) => [Math.max(0, a), Math.min(n - 1, b)]).filter(([a, b]) => a <= b));
  const keep = [];
  let cur = 0;
  for (const [a, b] of rem) {
    if (a > cur) keep.push([cur, a - 1]);
    cur = Math.max(cur, b + 1);
  }
  if (cur <= n - 1) keep.push([cur, n - 1]);
  return keep;
}

function keptCount(keep) { return keep.reduce((s, [a, b]) => s + b - a + 1, 0); }

function isKept(keep, f) { return keep.some(([a, b]) => f >= a && f <= b); }

// ranges minus [a, b]
function subtractRange(ranges, a, b) {
  const out = [];
  for (const [x, y] of mergeRanges(ranges)) {
    if (y < a || x > b) { out.push([x, y]); continue; }
    if (x < a) out.push([x, a - 1]);
    if (y > b) out.push([b + 1, y]);
  }
  return out;
}

// --- slow motion ------------------------------------------------------------
// speeds = [{ a, b, s }]: frames a..b (inclusive) play at speed s (e.g. 0.125 = 1/8).
// Slow motion holds each real frame longer; no frames are invented.

function normSpeeds(speeds) {
  return (speeds || []).filter((p) => p && p.b >= p.a && p.s > 0 && p.s < 1)
    .map((p) => ({ a: Math.round(p.a), b: Math.round(p.b), s: p.s })).sort((p, q) => p.a - q.a);
}

function speedAt(speeds, f) {
  for (const p of speeds || []) if (f >= p.a && f <= p.b) return p.s;
  return 1;
}

// Sets frames a..b to speed s (s >= 1 = normal speed), replacing what was there.
function setSpeed(speeds, a, b, s) {
  if (a > b) [a, b] = [b, a];
  const out = [];
  for (const p of normSpeeds(speeds)) {
    if (p.b < a || p.a > b) { out.push(p); continue; }
    if (p.a < a) out.push({ a: p.a, b: a - 1, s: p.s });
    if (p.b > b) out.push({ a: b + 1, b: p.b, s: p.s });
  }
  if (s < 1) out.push({ a, b, s });
  // join touching parts with the same speed
  const sorted = normSpeeds(out);
  const merged = [];
  for (const p of sorted) {
    const l = merged[merged.length - 1];
    if (l && l.s === p.s && p.a <= l.b + 1) l.b = Math.max(l.b, p.b);
    else merged.push({ ...p });
  }
  return merged;
}

// Source duration of frame f (seconds).
function frameDur(times, lastDur, f) {
  return f + 1 < times.length ? times[f + 1] - times[f] : lastDur;
}

// Length of the exported clip (seconds) after cuts and slow motion.
function outSeconds(times, lastDur, removed, speeds) {
  const n = times.length;
  let s = 0;
  const sp = normSpeeds(speeds);
  for (const [a, b] of keepRanges(n, removed)) {
    for (let f = a; f <= b; f++) s += frameDur(times, lastDur, f) / speedAt(sp, f);
  }
  return s;
}

// atempo only accepts 0.5..100 per instance, so chain halvings
function atempoChain(s) {
  const parts = [];
  let r = s;
  while (r < 0.5 - 1e-9) { parts.push(0.5); r /= 0.5; }
  parts.push(+r.toFixed(6));
  return parts.map((x) => `atempo=${x}`).join(',');
}

// --- tracks -----------------------------------------------------------------
// track = { id, name, keys: { [frame]: {x,y,w,h, m:'manual'|'auto', c?:conf} } }

function sortedKeyFrames(track) {
  return Object.keys(track.keys || {}).map(Number).sort((a, b) => a - b);
}

function lerp(a, b, t) { return a + (b - a) * t; }

// Blur items (tracks): a plate (box, follows keys), an area (box that stays
// where it is until `holdTo`), or a shape (polygon of points `pts`, also held).
// Keys are boxes {x,y,w,h}; a shape's keys also carry pts [[x,y],...] (0..1).

// bounding box of points
function bboxOf(pts) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function keyBox(k) {
  const b = { x: k.x, y: k.y, w: k.w, h: k.h };
  if (k.pts) b.pts = k.pts.map((p) => [p[0], p[1]]);
  return b;
}

// Box (and points) of a track at frame f, or null when the track is not active
// there. Between two keys it is linearly interpolated; after the last key an
// area or shape stays where it is until its holdTo frame.
function boxAt(track, f, frames = sortedKeyFrames(track)) {
  if (!frames.length || f < frames[0]) return null;
  const last = frames[frames.length - 1];
  if (f > last) return track.holdTo != null && f <= track.holdTo ? keyBox(track.keys[last]) : null;
  let lo = 0, hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid] <= f) lo = mid; else hi = mid - 1;
  }
  const f0 = frames[lo];
  const k0 = track.keys[f0];
  if (f0 === f || lo === frames.length - 1) return keyBox(k0);
  const f1 = frames[lo + 1];
  const k1 = track.keys[f1];
  const t = (f - f0) / (f1 - f0);
  if (k0.pts && k1.pts && k0.pts.length === k1.pts.length) {
    const pts = k0.pts.map((p, i) => [lerp(p[0], k1.pts[i][0], t), lerp(p[1], k1.pts[i][1], t)]);
    return { ...bboxOf(pts), pts };
  }
  return { x: lerp(k0.x, k1.x, t), y: lerp(k0.y, k1.y, t), w: lerp(k0.w, k1.w, t), h: lerp(k0.h, k1.h, t), ...(k0.pts ? { pts: k0.pts } : {}) };
}

function trackRange(track) {
  const f = sortedKeyFrames(track);
  if (!f.length) return null;
  return [f[0], Math.max(f[f.length - 1], track.holdTo != null ? track.holdTo : -1)];
}

// The box (or shape) made bigger by padPct % on every side.
function padBox(b, padPct) {
  const px = b.w * padPct / 100, py = b.h * padPct / 100;
  const out = { x: b.x - px, y: b.y - py, w: b.w + 2 * px, h: b.h + 2 * py };
  if (b.pts) {
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2, k = 1 + 2 * padPct / 100;
    out.pts = b.pts.map(([x, y]) => [cx + (x - cx) * k, cy + (y - cy) * k]);
  }
  return out;
}

// Nearest manual key strictly after (dir=+1) or before (dir=-1) frame f.
function nextManualKey(track, f, dir) {
  const fr = sortedKeyFrames(track).filter((k) => track.keys[k].m === 'manual');
  if (dir > 0) return fr.find((k) => k > f) ?? null;
  const before = fr.filter((k) => k < f);
  return before.length ? before[before.length - 1] : null;
}

// Common output frame rates; used only for encoder rate control.
const STD_RATES = [[24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [48, 1], [50, 1], [60000, 1001], [60, 1], [120, 1]];
function nearestStdRate(fps) {
  let best = STD_RATES[4], bd = Infinity;
  for (const r of STD_RATES) {
    const d = Math.abs(r[0] / r[1] - fps);
    if (d < bd) { bd = d; best = r; }
  }
  return best;
}

// The frame rate a clip was filmed at, as a standard rate [num, den]. Phone
// Auto-FPS clips vary a little below their rate, so a clip that is not exactly
// a standard rate counts as the nearest whole-number rate (24, 25, 30, 48, 50, 60, 120).
function clipRate(nominal, avg) {
  if (Math.abs(avg - nominal) < 0.01 * nominal) {
    let best = null, bd = 0.002 * nominal;
    for (const r of STD_RATES) { const d = Math.abs(r[0] / r[1] - nominal); if (d < bd) { bd = d; best = r; } }
    if (best) return best;
  }
  const whole = STD_RATES.filter((r) => r[1] === 1);
  let best = whole[0], bd = Infinity;
  for (const r of whole) { const d = Math.abs(r[0] - (avg || nominal)); if (d < bd) { bd = d; best = r; } }
  return best;
}
const rateLabel = (r) => (r[1] === 1 ? `${r[0]}` : (r[0] / r[1]).toFixed(2));

// Crop: crop = { x, y, w, h } as parts (0..1) of the clip's own picture (before
// turning), or null. In pixels of a W x H picture: even numbers (4:2:0 video),
// inside the picture, at least 32 px. null when there is no crop or it keeps
// (nearly) the whole picture.
const CROP_MIN = 32;
function cropPx(W, H, crop) {
  if (!crop || !(W > 0) || !(H > 0)) return null;
  const ev = (n) => Math.floor(n / 2) * 2;
  let x = ev(Math.max(0, Math.min(1, crop.x)) * W), y = ev(Math.max(0, Math.min(1, crop.y)) * H);
  let w = ev(Math.max(0, crop.w) * W), h = ev(Math.max(0, crop.h) * H);
  w = Math.max(CROP_MIN, Math.min(w, ev(W - x))); h = Math.max(CROP_MIN, Math.min(h, ev(H - y)));
  if (x + w > W) x = ev(W - w);
  if (y + h > H) y = ev(H - h);
  if (w >= ev(W) && h >= ev(H)) return null;
  return { x, y, w, h };
}

// The output frame. sizes: every clip's picture after crop and turning ({ w, h }).
// outHeight 0 = the biggest clip's size; 2160 / 1440 / 1080 = that standard 16:9 frame (3840x2160, ...),
// upright (2160x3840) when the biggest clip is upright; -1 = custom (customW x customH, e.g. 5120x2160).
// Every clip is then scaled to fit inside it, with black bars where its shape differs.
// trimBars: the frame's height is cut to the tallest clip after fitting, so the black bars at the top and bottom
// go away (completely for at least that clip).
function frameSize(sizes, outHeight, customW, customH, trimBars = false) {
  const ev = (n) => Math.max(2, Math.round(n / 2) * 2);
  const big = sizes.reduce((m, t) => (t.w * t.h > m.w * m.h ? t : m), sizes[0]);
  const H = Number(outHeight) || 0;
  let D;
  if (H === -1 && Number(customW) >= 16 && Number(customH) >= 16) D = { w: ev(Number(customW)), h: ev(Number(customH)) };
  else if (H > 0) { const L = ev(H * 16 / 9); D = big.h > big.w ? { w: ev(H), h: L } : { w: L, h: ev(H) }; }
  else D = { w: big.w, h: big.h };
  if (trimBars) {
    const fitH = (t) => Math.min(D.h, ev(t.h * Math.min(D.w / t.w, D.h / t.h)));   // as the export's fitInto
    const top = Math.max(...sizes.map(fitH));
    if (top < D.h) D = { w: D.w, h: top, trimmed: D.h - top };
  }
  return D;
}

// ---------------------------------------------------------------- zoom over time
// A clip's zooms: [{ id, start, end, ramp, keys: { [frame]: { cx, cy, z } } }]
//   start / end: source frames (end null = to the clip's end). From `start` the picture zooms in over `ramp`
//   seconds; it zooms back out over `ramp` seconds so that `end` shows the whole picture again.
//   ramp -1 = "until the end": it keeps zooming in the whole time, reaching full zoom on its last frame
//   (`end`, or the clip's last frame), then (with an end) cuts back to the whole picture.
//   keys: where the zoom points (centre cx, cy in 0..1 of the cropped, turned picture) and how far (z >= 1); the
//   zoom glides between keys (eased), and holds the first / last key before / after them.
// zoomAt -> { x, y, w, h } (0..1 of the cropped, turned picture; w = h = 1/z) or null where nothing is zoomed.
const ZOOM_MAX = 8;
const ease = (p) => (p <= 0 ? 0 : p >= 1 ? 1 : p * p * (3 - 2 * p));
function zoomSegEnd(zm, nFrames) { return zm.end === null || zm.end === undefined ? nFrames - 1 : Math.min(zm.end, nFrames - 1); }
function zoomKeyAt(zm, f) {
  const ks = Object.keys(zm.keys || {}).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!ks.length) return { cx: 0.5, cy: 0.5, z: 1 };
  const K = (k) => zm.keys[k];
  if (f <= ks[0]) return { ...K(ks[0]) };
  if (f >= ks[ks.length - 1]) return { ...K(ks[ks.length - 1]) };
  let i = 0;
  while (i + 1 < ks.length && ks[i + 1] <= f) i++;
  const a = K(ks[i]), b = K(ks[i + 1]), p = ease((f - ks[i]) / (ks[i + 1] - ks[i]));
  return { cx: a.cx + (b.cx - a.cx) * p, cy: a.cy + (b.cy - a.cy) * p, z: Math.exp(Math.log(a.z) + (Math.log(b.z) - Math.log(a.z)) * p) };
}
// the box of a key (kept inside the picture)
function zoomBox(k) {
  const z = Math.max(1, Math.min(ZOOM_MAX, Number(k.z) || 1)), w = 1 / z;
  const x = Math.min(1 - w, Math.max(0, k.cx - w / 2)), y = Math.min(1 - w, Math.max(0, k.cy - w / 2));
  return { x, y, w, h: w };
}
function zoomSegAt(zooms, f, nFrames) {
  for (const zm of zooms || []) if (f >= zm.start && f <= zoomSegEnd(zm, nFrames)) return zm;
  return null;
}
function zoomAt(zooms, f, fps, nFrames) {
  const zm = zoomSegAt(zooms, f, nFrames);
  if (!zm) return null;
  const end = zoomSegEnd(zm, nFrames), len = end - zm.start;
  const tgt = zoomBox(zoomKeyAt(zm, f));
  // ramps in and out (shorter when the zoom itself is short); the zoom-out ends exactly on `end` only when the
  // zoom has an end (null = holds to the clip's end)
  const hasEnd = !(zm.end === null || zm.end === undefined);
  const whole = Number(zm.ramp) < 0;
  let R = whole ? len : Math.round(Math.max(0, Number(zm.ramp) || 0) * (fps || 30));
  if (!whole) R = Math.min(R, hasEnd ? Math.floor(len / 2) : len);
  let e = 1;
  if (R > 0) {
    if (f - zm.start < R) e = Math.min(e, ease((f - zm.start) / R));
    if (hasEnd && !whole && end - f < R) e = Math.min(e, ease((end - f) / R));
  } else if (hasEnd && !whole && f === end && len > 0) e = 0;
  if (e >= 1) return tgt.w < 1 - 1e-9 ? tgt : null;
  if (e <= 0) return null;
  // zoom about the point that stays still (the box grows from the whole picture to the target without sliding)
  const w = Math.exp(Math.log(tgt.w) * e);
  if (w >= 1 - 1e-9) return null;
  const k = tgt.w < 1 - 1e-9 ? (1 - w) / (1 - tgt.w) : e;
  return { x: tgt.x * k, y: tgt.y * k, w, h: w };
}

const api = {
  zoomAt, zoomKeyAt, zoomBox, zoomSegAt, zoomSegEnd, ZOOM_MAX,
  bboxOf, cropPx, CROP_MIN, frameSize,
  clipRate, rateLabel,
  mergeRanges, keepRanges, keptCount, isKept, sortedKeyFrames, boxAt, trackRange, padBox,
  nextManualKey, nearestStdRate, subtractRange, normSpeeds, speedAt, setSpeed, frameDur, outSeconds, atempoChain,
};
// Usable from Node (require) and from the renderer page (<script> -> window.TL)
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.TL = api;
})(typeof window !== 'undefined' ? window : globalThis);
