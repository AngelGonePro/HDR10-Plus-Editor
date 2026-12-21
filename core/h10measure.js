'use strict';
// HDR10+ metadata measured from the picture, for the parts of an export whose clip
// has none of its own (MotionCam RAW clips, plain HDR10 clips), with "Add HDR10+" on.
//
// Measured on the encoded part itself (after blur, crop, zoom and fades), every
// frame, from every second pixel in each direction (nearest pixel, no averaging, so
// highlights keep their real brightness). Per frame, per pixel maxRGB = the brightest
// of R, G and B in linear light. Values are in 0.1-nit units (0..100000), like
// hdr10plus_tool's JSON.
//   MaxScl: peak of R, G and B
//   AverageRGB: average maxRGB (linear light)
//   DistributionValues at DistributionIndex [1, 5, 10, 25, 50, 75, 90, 95, 99]:
//     1, 25, 50, 75, 90, 95: those maxRGB percentiles
//     "5":  the 99.99 % maxRGB percentile (DistributionY99 in the HDR10+ spec)
//     "10": the percentage (0..100) of pixels at or below 100 nits (DistributionY100nit)
//     "99": the 99.98 % maxRGB percentile
//   (meaning of "5" and "10" per hdr10plus_tool's author quoting the HDR10+ spec:
//   discourse.coreelec.org/t/dynamic-conversion-of-hdr10-sei-to-dv-p8-nal/51770?page=19)
//   NumberOfWindows 1, TargetedSystemDisplayMaximumLuminance 0, no Bezier curve: the
//   player builds its own curve for its screen from these values.
const path = require('path');
const proc = require('./proc');
const log = require('./log');

const M1 = 2610 / 16384, M2 = 2523 / 4096 * 128, C1 = 3424 / 4096, C2 = 2413 / 4096 * 32, C3 = 2392 / 4096 * 32;
// 16-bit full-range PQ code -> 0.1-nit units
const LUT = new Float64Array(65536);
for (let c = 0; c < 65536; c++) {
  const p = Math.pow(c / 65535, 1 / M2);
  LUT[c] = Math.min(100000, Math.pow(Math.max(p - C1, 0) / (C2 - C3 * p), 1 / M1) * 100000);
}
const PQ100 = (() => { let c = 0; while (c < 65535 && LUT[c + 1] <= 1000) c++; return c; })(); // highest code <= 100 nits
const INDEX = [1, 5, 10, 25, 50, 75, 90, 95, 99];
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

// One frame's planes (gbrp16le: G, B, R) -> entry
function entryOf(buf, W, H, hist) {
  const n = W * H;
  const g = new Uint16Array(buf.buffer, buf.byteOffset, n);
  const b = new Uint16Array(buf.buffer, buf.byteOffset + 2 * n, n);
  const r = new Uint16Array(buf.buffer, buf.byteOffset + 4 * n, n);
  hist.fill(0);
  let mr = 0, mg = 0, mb = 0, sum = 0;
  for (let i = 0; i < n; i++) {
    const R = r[i], G = g[i], B = b[i];
    if (R > mr) mr = R;
    if (G > mg) mg = G;
    if (B > mb) mb = B;
    const m = R > G ? (R > B ? R : B) : (G > B ? G : B);
    hist[m]++;
    sum += LUT[m];
  }
  // code at or above which (100 - q) % of pixels lie
  const pct = (q) => {
    const want = Math.min(n, Math.max(1, Math.ceil(n * q / 100)));
    let acc = 0;
    for (let c = 0; c < 65536; c++) { acc += hist[c]; if (acc >= want) return c; }
    return 65535;
  };
  let low = 0;
  for (let c = 0; c <= PQ100; c++) low += hist[c];
  const v = (q) => Math.round(LUT[pct(q)]);
  return {
    LuminanceParameters: {
      AverageRGB: Math.round(sum / n),
      LuminanceDistributions: {
        DistributionIndex: INDEX.slice(),
        DistributionValues: [v(1), v(99.99), Math.round(100 * low / n), v(25), v(50), v(75), v(90), v(95), v(99.98)],
      },
      MaxScl: [Math.round(LUT[mr]), Math.round(LUT[mg]), Math.round(LUT[mb])],
    },
    NumberOfWindows: 1,
    TargetedSystemDisplayMaximumLuminance: 0,
  };
}

// hevcFile: a raw HEVC part (PQ, BT.2020, limited range) of `count` frames at W x H.
// -> array of `count` entries; throws when the frame count differs.
async function measureHevc(paths, hevcFile, count, W, H) {
  const w = even(W / 2), h = even(H / 2);
  const frameBytes = w * h * 3 * 2;
  const entries = [];
  const hist = new Uint32Array(65536);
  let pend = [], have = 0;
  const t0 = Date.now();
  const take = (chunk) => {
    pend.push(chunk); have += chunk.length;
    while (have >= frameBytes) {
      const all = pend.length === 1 ? pend[0] : Buffer.concat(pend, have);
      // copy into an aligned buffer (Uint16Array needs an even offset)
      const f = Buffer.alloc(frameBytes);
      all.copy(f, 0, 0, frameBytes);
      entries.push(entryOf(f, w, h, hist));
      const rest = all.subarray(frameBytes);
      pend = rest.length ? [rest] : []; have = rest.length;
    }
  };
  await proc.run(paths.ffmpeg, ['-hide_banner', '-nostats', '-v', 'error', '-f', 'hevc', '-i', hevcFile, '-map', '0:v:0',
    '-vf', `zscale=w=${w}:h=${h}:f=point:pin=bt2020:p=bt2020:tin=smpte2084:t=smpte2084:min=2020_ncl:m=gbr:rin=limited:r=full,format=gbrp16le`,
    '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], { onStdoutData: take });
  if (entries.length !== count) throw new Error(`HDR10+ measurement read ${entries.length} frames of ${path.basename(hevcFile)}, expected ${count}`);
  const peak = Math.max(...entries.map((e) => Math.max(...e.LuminanceParameters.MaxScl))) / 10;
  log.info(`${path.basename(hevcFile)}: HDR10+ measured from the picture for ${count} frames (${w}x${h} samples, peak ${peak.toFixed(0)} nits, ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  return entries;
}

// Per-frame entries -> per-scene entries (dynamic metadata by scene, like the Dolby Vision
// the app generates; per-frame values would make a tone-mapping screen pump with every
// small change). Same scene rules as core/measure.js buildSceneShots: a cut is a jump of
// the frame peak (600) or average (300) on the 12-bit PQ scale; a scene is at least 24
// frames, a longer stretch is split into pieces of at most 120 frames. In a scene: MaxScl
// and every brightness value = the highest measured in it (never below a frame's own),
// AverageRGB and the share of pixels at or below 100 nits = their average.
function byScene(entries, tag = '') {
  const n = entries.length;
  if (!n) return entries;
  const pq12 = (v) => {
    const y = Math.pow(Math.min(1, Math.max(0, v / 100000)), M1);
    return Math.round(Math.pow((C1 + C2 * y) / (1 + C3 * y), M2) * 4095);
  };
  const mx = entries.map((e) => pq12(Math.max(...e.LuminanceParameters.MaxScl)));
  const av = entries.map((e) => pq12(e.LuminanceParameters.AverageRGB));
  const starts = [0];
  for (let i = 1; i < n; i++) if (Math.abs(av[i] - av[i - 1]) > 300 || Math.abs(mx[i] - mx[i - 1]) > 600) starts.push(i);
  const merged = [0];
  for (const st of starts.slice(1)) if (st - merged[merged.length - 1] >= 24) merged.push(st);
  if (merged.length > 1 && n - merged[merged.length - 1] < 24) merged.pop();
  const bounds = [];
  merged.forEach((s0, k) => {
    const e0 = k + 1 < merged.length ? merged[k + 1] : n, len = e0 - s0, pieces = Math.max(1, Math.ceil(len / 120));
    for (let p = 0; p < pieces; p++) bounds.push([s0 + Math.round(len * p / pieces), s0 + Math.round(len * (p + 1) / pieces)]);
  });
  const out = new Array(n);
  for (const [a, b] of bounds) {
    const seg = entries.slice(a, b).map((e) => e.LuminanceParameters);
    const d0 = seg[0].LuminanceDistributions;
    const vals = d0.DistributionValues.map((_, i) => (d0.DistributionIndex[i] === 10
      ? Math.round(seg.reduce((s, L) => s + L.LuminanceDistributions.DistributionValues[i], 0) / seg.length)
      : Math.max(...seg.map((L) => L.LuminanceDistributions.DistributionValues[i]))));
    const L = {
      AverageRGB: Math.round(seg.reduce((s, x) => s + x.AverageRGB, 0) / seg.length),
      LuminanceDistributions: { DistributionIndex: d0.DistributionIndex.slice(), DistributionValues: vals },
      MaxScl: [0, 1, 2].map((c) => Math.max(...seg.map((x) => x.MaxScl[c]))),
    };
    for (let i = a; i < b; i++) out[i] = { ...entries[i], LuminanceParameters: JSON.parse(JSON.stringify(L)) };
  }
  log.info(`${tag}: HDR10+ by scene: ${bounds.length} scene(s) in ${n} frames${bounds.length > 1 ? ` (starting at frames ${bounds.map((x) => x[0]).join(', ')})` : ''}`);
  return out;
}

// Gives measured entries the same shape (HDR10+ profile) as the other clips' entries,
// since a file has one profile: with a guided tone curve (profile B) there, these get a
// straight curve (knee at 0, anchors on the diagonal, the same number as there) for a
// display as bright as this part's own peak - "shown 1:1", no tone mapping added. With
// an empty curve there, the same empty curve and target. Without a curve there
// (profile A): none here either.
function matchProfile(entries, ref) {
  if (!ref || !ref.BezierCurveData) return entries;
  const n = (ref.BezierCurveData.Anchors || []).length;
  const peak = Math.max(1, ...entries.map((e) => Math.max(...e.LuminanceParameters.MaxScl)));
  const target = n > 0 ? Math.min(10000, Math.max(1, Math.ceil(peak / 10))) : ref.TargetedSystemDisplayMaximumLuminance;
  const anchors = Array.from({ length: n }, (_, k) => Math.round((k + 1) * 1023 / (n + 1)));
  return entries.map((e) => ({
    BezierCurveData: { Anchors: anchors.slice(), KneePointX: 0, KneePointY: 0 },
    ...e,
    TargetedSystemDisplayMaximumLuminance: target,
  }));
}

module.exports = { measureHevc, byScene, matchProfile, entryOf, LUT };
