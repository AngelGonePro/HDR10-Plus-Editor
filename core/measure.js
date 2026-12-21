'use strict';
// Real brightness of a clip, measured from its pixels, and per-scene Dolby
// Vision brightness (Level 1) built from it. Same method as the SDR->HDR
// converter (sdr-hdr-enhancer):
//  - every frame (DV_MEASURE_STEP in .env: 1 = every frame, 5 = every 5th like
//    the converter, faster) is converted to RGB; per pixel the brightest of R, G and B
//    ("maxRGB", what MaxCLL means) is taken. Its peak gives MaxCLL, and its
//    average in LINEAR light gives MaxFALL. Limited-range video is read as
//    limited range. (Reading only luma, averaging PQ codes instead of light, or
//    treating limited range as full range all under-read the brightness.)
//  - HLG is first converted to PQ for BT.2100's 1000-nit reference display.
//  - cuts are found from jumps in peak/average; every scene gets its own
//    max/avg, never below what was measured in it and never above the clip's
//    MaxCLL / MaxFALL. Anything unexpected returns { error } and the caller
//    falls back to flat metadata.
const fs = require('fs');
const path = require('path');
const proc = require('./proc');
const log = require('./log');

const PQ = { m1: 0.1593017578125, m2: 78.84375, c1: 0.8359375, c2: 18.8515625, c3: 18.6875 };
// PQ signal (0..1) -> nits
function pqToNits(v) {
  const vp = Math.pow(Math.min(1, Math.max(0, v)), 1 / PQ.m2);
  return Math.pow(Math.max(vp - PQ.c1, 0) / (PQ.c2 - PQ.c3 * vp), 1 / PQ.m1) * 10000;
}
// nits -> PQ signal (0..1)
function nitsToPq(n) {
  const y = Math.pow(Math.min(1, Math.max(0, n / 10000)), PQ.m1);
  return Math.pow((PQ.c1 + PQ.c2 * y) / (1 + PQ.c3 * y), PQ.m2);
}
const nitsToPq12 = (n) => Math.max(0, Math.min(4095, Math.round(nitsToPq(n) * 4095)));

// After this the Y plane is maxRGB as 16-bit full-range PQ (YMAX -> MaxCLL) and
// the U plane the same values in linear light (65535 = 10000 nits), whose frame
// average UAVG is the true frame-average light level.
const RGB_MEASURE_TAIL = 'zscale=pin=bt2020:p=bt2020:tin=smpte2084:t=smpte2084:min=2020_ncl:rin=limited:r=full,format=gbrp16le,' +
  'extractplanes=r+g+b[sr][sg][sb];[sr][sg]blend=all_mode=lighten[srg];[srg][sb]blend=all_mode=lighten[smx];[smx]split[a][b];' +
  "[b]lut=y='clip(10000*pow(max(pow(val/65535,1/78.84375)-0.8359375,0)/(18.8515625-18.6875*pow(val/65535,1/78.84375)),1/0.1593017578125)*65535/10000,0,65535)'[lin0];" +
  '[lin0]split[lin][lin2];[a][lin][lin2]mergeplanes=0x001020:yuv444p16le,signalstats';
const HLG_TO_PQ = 'zscale=pin=bt2020:p=bt2020:tin=arib-std-b67:t=smpte2084:min=2020_ncl:m=2020_ncl:rin=limited:r=limited:npl=1000,format=yuv420p10le,';

function filterFor(info, step = 1) {
  return `select='not(mod(n\\,${step}))',format=yuv420p10le,${info.isHLG ? HLG_TO_PQ : ''}${RGB_MEASURE_TAIL},metadata=print:file=-`;
}

// Measures a clip (every `step`th frame). Returns { maxCLL, maxFALL, perSample: { step, scale, ymax, yavg }, samples }
// or { error }. onProgress(0..1).
async function measure(paths, info, onProgress = () => {}, step = 1) {
  step = Math.max(1, Math.round(Number(step) || 1));
  const name = path.basename(info.path);
  if (!info.isPQ && !info.isHLG) return { error: 'not an HDR (PQ/HLG) clip' };
  const ymax = [], yavg = [], uavg = [];
  const expected = Math.ceil(info.nFrames / step);
  const take = (ln) => {
    let m;
    if ((m = /lavfi\.signalstats\.YMAX=(\d+)/.exec(ln))) { ymax.push(parseInt(m[1], 10)); if (ymax.length % 20 === 0) onProgress(Math.min(1, ymax.length / expected)); }
    else if ((m = /lavfi\.signalstats\.YAVG=([\d.]+)/.exec(ln))) yavg.push(parseFloat(m[1]));
    else if ((m = /lavfi\.signalstats\.UAVG=([\d.]+)/.exec(ln))) uavg.push(parseFloat(m[1]));
  };
  log.info(`${name}: measuring its real brightness (${step === 1 ? 'every frame' : `every ${step}th frame`}, brightest of R/G/B per pixel${info.isHLG ? ', HLG read for a 1000-nit display' : ''})`);
  const t0 = Date.now();
  try {
    await proc.run(paths.ffmpeg, ['-hide_banner', '-nostats', '-i', info.path, '-map', '0:v:0', '-an', '-sn', '-dn',
      '-vf', filterFor(info, step), '-fps_mode', 'passthrough', '-f', 'null', '-'], { onStdoutLine: take });
  } catch (e) {
    if (e.cancelled) throw e;
    return { error: `measurement failed: ${e.message.split('\n')[0]}` };
  }
  if (!ymax.length || ymax.length !== yavg.length || ymax.length !== uavg.length) {
    return { error: `incomplete readings (${ymax.length}/${yavg.length}/${uavg.length})` };
  }
  const maxCLL = Math.round(ymax.reduce((a, v) => Math.max(a, pqToNits(v / 65535)), 0));
  const maxFALL = Math.round(uavg.reduce((a, v) => Math.max(a, v * 10000 / 65535), 0));
  log.info(`${name}: measured MaxCLL=${maxCLL} MaxFALL=${maxFALL} nits from ${ymax.length} sampled frames (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  onProgress(1);
  return { maxCLL, maxFALL, samples: ymax.length, perSample: { step, scale: 65535, ymax, yavg: yavg.map((v) => Math.round(v * 10) / 10) } };
}

// Cached per clip (the cache folder of the clip) - measuring a 4K clip takes a while.
async function measureCached(paths, info, cacheFile, onProgress, step = 1) {
  let st = null;
  try { st = fs.statSync(info.path); } catch (_) { /* no cache key */ }
  const key = { path: info.path, size: st ? st.size : null, mtime: st ? Math.round(st.mtimeMs) : null, nFrames: info.nFrames, step: Math.max(1, Math.round(Number(step) || 1)), v: 1 };
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (JSON.stringify(c.key) === JSON.stringify(key) && c.result && !c.result.error) {
        log.info(`${path.basename(info.path)}: using its measured brightness from ${cacheFile} (MaxCLL=${c.result.maxCLL} MaxFALL=${c.result.maxFALL})`);
        return c.result;
      }
    } catch (_) { /* measure again */ }
  }
  const r = await measure(paths, info, onProgress, step);
  if (cacheFile && !r.error) {
    try { fs.mkdirSync(path.dirname(cacheFile), { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify({ key, result: r })); log.file(`Brightness measurement saved: ${cacheFile}`); } catch (_) { /* not cached */ }
  }
  return r;
}

// ---- Per-scene Dolby Vision L1 (ported from the converter's buildSceneShots) ----
// Turns the per-sample readings (every 5th frame) into per-shot Level 1 for
// dovi_tool's generator ("shots" with Level1 blocks, see dovi_tool docs/generator.md).
//  - a shot's max_pq is never below what was measured in it, never above the
//    clip's MaxCLL; avg_pq never above MaxFALL; min_pq stays 1
//  - shots shorter than 24 frames are merged into the previous one, longer than
//    120 frames split; within continuous footage values rise at once but fall gradually
//  - knownCuts: first frames of new shots known from elsewhere (a MotionCam RAW clip's automatic grade finds
//    them exactly, also where the graded picture changes too little for the jump test below)
function buildSceneShots(perSample, frameCount, flatMaxPq, flatAvgPq, knownCuts = []) {
  try {
    if (!perSample || !Array.isArray(perSample.ymax) || !Array.isArray(perSample.yavg)) return { error: 'no per-frame readings' };
    const step = perSample.step | 0, n = perSample.ymax.length;
    if (!(step > 0) || n !== perSample.yavg.length) return { error: 'inconsistent readings' };
    if (!(frameCount > 0)) return { error: 'unknown frame count' };
    const expected = Math.ceil(frameCount / step);
    if (n < 8 || Math.abs(n - expected) > 2) return { error: `reading count ${n} does not match the ${frameCount} frames of the clip (expected about ${expected})` };
    const codeMax = perSample.scale || 1023;
    const toPq = (code) => Math.max(0, Math.min(4095, Math.round((code / codeMax) * 4095)));
    const mx = perSample.ymax.map(toPq), av = perSample.yavg.map(toPq);
    const CUT_AVG = 300, CUT_MAX = 600, MIN_SHOT = 24, MAX_SHOT = 120, SLEW = 200;
    const starts = [0];
    for (let i = 1; i < n; i++) {
      if (Math.abs(av[i] - av[i - 1]) > CUT_AVG || Math.abs(mx[i] - mx[i - 1]) > CUT_MAX) starts.push(i);
    }
    for (const f of knownCuts || []) {
      const si = Math.ceil(Number(f) / step);
      if (si > 0 && si < n && !starts.includes(si)) starts.push(si);
    }
    starts.sort((a, b) => a - b);
    const cuts = starts.length - 1;
    const minS = Math.ceil(MIN_SHOT / step), maxS = Math.ceil(MAX_SHOT / step);
    const merged = [0];
    for (let k = 1; k < starts.length; k++) { if (starts[k] - merged[merged.length - 1] >= minS) merged.push(starts[k]); }
    if (merged.length > 1 && n - merged[merged.length - 1] < minS) merged.pop();
    const bounds = [];
    for (let k = 0; k < merged.length; k++) {
      const s0 = merged[k], e0 = (k + 1 < merged.length) ? merged[k + 1] : n, len = e0 - s0;
      const pieces = Math.max(1, Math.ceil(len / maxS));
      for (let p = 0; p < pieces; p++) {
        const ps = s0 + Math.round(len * p / pieces), pe = s0 + Math.round(len * (p + 1) / pieces);
        if (pe > ps) bounds.push({ s: ps, e: pe, cut: p === 0 });
      }
    }
    const shots = []; let prev = null, floorViolations = 0;
    for (const b of bounds) {
      let m = 0, aSum = 0;
      for (let i = b.s; i < b.e; i++) { if (mx[i] > m) m = mx[i]; aSum += av[i]; }
      let a = Math.round(aSum / (b.e - b.s));
      const rawMax = m;
      if (prev && !b.cut) { m = Math.max(m, prev.max - SLEW); a = Math.max(a, prev.avg - SLEW); }
      m = Math.min(m, flatMaxPq); a = Math.min(a, flatAvgPq);
      if (a > m - 1) a = Math.max(1, m - 1);
      m = Math.max(m, a + 1);
      if (m < Math.min(rawMax, flatMaxPq)) floorViolations++;
      a = Math.max(1, a);
      shots.push({ start: Math.min(frameCount - 1, b.s * step), max: m, avg: a, rawMax });
      prev = shots[shots.length - 1];
    }
    for (let k = 0; k < shots.length; k++) shots[k].duration = ((k + 1 < shots.length) ? shots[k + 1].start : frameCount) - shots[k].start;
    const clean = shots.filter((s) => s.duration > 0);
    if (!clean.length || clean[0].start !== 0) return { error: 'shot list invalid' };
    const total = clean.reduce((t, s) => t + s.duration, 0);
    if (total !== frameCount) return { error: `shot durations (${total}) do not add up to the ${frameCount} frames` };
    if (floorViolations) return { error: `internal check failed (${floorViolations} shots below their measured peak)` };
    return {
      shots: clean.map((s) => ({ start: s.start, duration: s.duration, metadata_blocks: [{ Level1: { min_pq: 1, max_pq: s.max, avg_pq: s.avg } }] })),
      info: { shots: clean.length, cuts, maxLo: Math.min(...clean.map((s) => s.max)), maxHi: Math.max(...clean.map((s) => s.max)),
        avgLo: Math.min(...clean.map((s) => s.avg)), avgHi: Math.max(...clean.map((s) => s.avg)) },
    };
  } catch (e) { return { error: String((e && e.message) || e) }; }
}

module.exports = { measure, measureCached, buildSceneShots, pqToNits, nitsToPq, nitsToPq12, filterFor };
