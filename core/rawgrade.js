'use strict';
// The automatic grade of a raw clip: exposure and white balance over time, and the
// per-frame parameters for core/rawdev.js. The manual grade (the Grade panel) is
// applied on top of it.
//
// Exposure: the clip is measured (scene luminance of sampled frames). Every frame's
// camera exposure (shutter time x ISO, from its metadata) is divided out first, so
// the phone's own exposure steps between frames don't show as flicker, and the
// brightness is judged in absolute scene terms:
//   - the scene's mid-grey goes to MID nits (36 nits = 18% of the 203-nit HDR
//     reference white, BT.2408) for normal and bright scenes
//   - darker scenes (night, dim rooms) only get part of the way, so night stays
//     night (the converter's opposite lesson: a typical dark source must not come
//     out near-black either, so the minimum is still clearly visible)
//   - the key is a trimmed log-average (without the darkest 5% and brightest 5%),
//     so a bright sky or a lamp does not decide a person's brightness
//   - bright areas are never made brighter than they really were (the converter's
//     "bright scene overexposed" lesson): the brightest 10% of the frame (in max(R,G,B))
//     is shown at most at its real luminance, or BRIGHT nits (30% of the peak) if that
//     is higher, when it is far brighter (3 to 5 stops and more) than the scene's average. A screen or stage in a dark room, a lit window at night: the dark
//     surroundings no longer push the bright subject up. Daylight is unaffected (it is
//     always shown darker than reality). When this limit lowers a dark scene, the
//     night darkening is reduced by as much (never both).
//   - peak 300 nits by default, like the converter's final setting: content stays under
//     the lowest HDR display class (DisplayHDR 400), so every TV shows it about the same
// Over time: brief brightness excursions (lightning, a camera flash, under 0.6 s) are
// ignored: their frames keep the exposure around them, so a flash stays bright and
// nothing pumps after it. Otherwise constant within a shot except for slow adaptation
// (a +-0.5 s median, then darkening within 0.35 s, brightening within 1 s); a cut (a
// lasting jump of the scene's brightness) starts fresh. White balance: the frames' as-shot neutral,
// smoothed over +-0.5 s within a shot (phones' auto white balance jitters).
const dev = require('./rawdev');

const DEFAULTS = { peak: 300, white: 203, mid: 36, vib: 0.12, bright: 0.3 };
const MANUAL_ZERO = { exposure: 0, contrast: 0, highlights: 0, shadows: 0, saturation: 1, warmth: 0, tint: 0 };

function frameExposure(meta, cam) {
  const t = Number(meta.exposureTime), iso = Number(meta.iso);
  // exposureTime is in nanoseconds in MotionCam's metadata (values like 16666666 for 1/60 s); seconds if small
  const sec = t > 1000 ? t / 1e9 : t > 0 ? t : 0;
  const ap = Number(meta.aperture) || (Array.isArray(cam.apertures) && Number(cam.apertures[0])) || 0;
  if (!(sec > 0) || !(iso > 0)) return null;
  return { sec, iso, aperture: ap > 0 ? ap : 1.8, gain: sec * iso };
}
// absolute scene luminance (cd/m2) of a sensor value v (0..1 of clip) at a given exposure,
// from the saturation-based ISO definition: H_sat = 78 / S, H = 0.65 L t / N^2
const absLum = (v, e) => (v * 120 * e.aperture * e.aperture) / (e.sec * e.iso);

// mid-grey brightness (nits) for a scene whose key is L cd/m2
function midFor(L, mid) {
  if (!(L > 0)) return mid;
  if (L >= 40) return mid;
  return Math.max(mid * 0.22, mid * Math.pow(L / 40, 0.38));
}

// noise-dependent processing from ISO
function noiseSettings(iso) {
  const l = Math.log2(Math.max(50, iso || 100) / 100);           // 0 at ISO 100, 5 at 3200
  const k = Math.max(0, Math.min(1, l / 5));
  // chroma noise smoothing radius (light-weighted, keeps luminance; colour only, never brightness detail). Phone
  // sensors have small pixels: their red and blue are noisy even at low ISO, and where both dip a pixel flashes
  // green for a frame (green flicker on darker buildings). Always on, wider from ISO 100 and 800.
  const chromaRadius = iso >= 800 ? 3 : iso >= 100 ? 2 : 1;
  return { sharpen: 0.45 - 0.3 * k, sharpenThreshold: 0.003 + 0.006 * k, chromaDenoise: Math.max(0, Math.min(0.7, (l - 3) * 0.3)), chromaRadius };
}

function median(a) { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; }

// Builds the plan from per-frame metadata and the analysis of sampled frames.
// metas: frame metadata (all frames); timesSec: frame times; samples: [{ i, stats }] (stats from rawdev.analyzeFrame
// computed with that frame's colour transform and black/white)
function buildPlan({ cam, metas, timesSec, samples, settings = {} }) {
  const S = { ...DEFAULTS, ...settings };
  const n = metas.length;
  const exps = metas.map((m) => frameExposure(m, cam));
  const haveExp = exps.every(Boolean);
  // ---- white balance: smoothed neutral per frame (cuts handled below)
  const neutral0 = metas.map((m) => (Array.isArray(m.asShotNeutral) && m.asShotNeutral.length >= 3 ? m.asShotNeutral.slice(0, 3).map(Number) : [1, 1, 1]));
  // ---- exposure per sample, in absolute terms when the metadata allows it
  const brightNits = (Number(S.bright) || 0.3) * (Number(S.peak) || 300);
  const sm0 = samples.map((s) => {
    const e = exps[s.i];
    const key = s.stats.keyTrim || s.stats.key;
    const L = haveExp ? absLum(key, e) : null;
    const mid = haveExp ? midFor(L, S.mid) : S.mid;
    // large bright areas: the brightest 10% (not 5%: a band of sky or a window is a highlight, the peak already
    // holds it; a screen or stage filling a large part of the frame is the subject)
    const m95 = s.stats.m90 || s.stats.m95 || s.stats.p95 || key;
    let w = 0, L95 = null;
    if (haveExp) {
      L95 = absLum(m95, e);
      // the limit below applies where the bright part is far brighter than the scene's average (a lit subject in
      // dark surroundings: 3 stops = none, 5 stops and more = all; a window or sky 2 stops over a room is an ordinary
      // highlight), or where a real part of the frame is very dark (6 stops under the bright parts: a cinema hall
      // and the black around a screen that fills most of the frame, so the screen itself sets the average): 5% -> 15%
      const gap = Math.log2(Math.max(L95, 1e-6) / Math.max(L, 1e-6));
      const sstep = (x) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
      w = Math.max(sstep((gap - 3) / 2), sstep(((Number(s.stats.dark6) || 0) - 0.05) / 0.1));
    }
    return { s, e, key, L, mid, m95, L95, w };
  });
  // A screen, stage or lamp in dark surroundings has a fixed brightness of its own: when the film cuts to a darker
  // shot it really got darker and must not be re-exposed brighter. So the limit is set by the brightest level the
  // bright part showed within +-15 s (in such surroundings), not by each frame alone. Short excursions (lightning,
  // a flash, under 0.5 s) do not count: the level must last (minimum over +-0.25 s) before it is held.
  const HOLD = 15, LAST = 0.25;
  const tOf = (x) => timesSec[x.s.i];
  const lasting = sm0.map((x) => {
    if (!(x.w > 0.5)) return 0;
    let v = x.L95;
    for (const y of sm0) if (Math.abs(tOf(y) - tOf(x)) <= LAST) v = Math.min(v, y.w > 0.5 ? y.L95 : 0);
    return v;
  });
  const sm = sm0.map((x) => {
    const { s, e, key, L, mid, m95, L95, w } = x;
    // nits per sensor unit for this frame (the key at the normal mid-grey; a dark scene is darkened by the
    // tone curve's night gain instead, so its lights stay bright), and the same in absolute terms
    let K = S.mid / Math.max(key, 1e-6);
    let logN = Math.log2(mid / S.mid);
    // large bright areas no brighter than in reality (or BRIGHT nits)
    let capStops = 0;
    if (haveExp) {
      let Lref = L95;
      if (w > 0) for (let k = 0; k < sm0.length; k++) if (Math.abs(tOf(sm0[k]) - tOf(x)) <= HOLD && lasting[k] > Lref) Lref = lasting[k];
      const gain = K * m95 / Math.max(L95, 1e-6);                     // nits shown per real cd/m2 (same for all levels)
      const gainCap = Math.max(1, brightNits / Math.max(Lref, 1e-6));
      if (gain > gainCap) capStops = -Math.log2(gain / gainCap);
      capStops *= w;
    } else if (K * m95 > Number(S.peak || 300)) capStops = -Math.log2(K * m95 / Number(S.peak || 300));
    if (capStops < 0) { K *= Math.pow(2, capStops); logN = Math.min(0, logN - capStops); }
    const Kabs = haveExp ? K * (e.sec * e.iso) : K;                 // K = Kabs / gain
    return { i: s.i, t: timesSec[s.i], key, L, mid, capStops, logK: Math.log2(Kabs), logN, logL: Math.log2(haveExp ? Math.max(L, 1e-4) : Math.max(key, 1e-6)), stats: s.stats };
  });
  // ---- cuts: a jump of the scene's brightness of more than 1.5 stops between two samples
  let cutAt = [0];
  for (let k = 1; k < sm.length; k++) if (Math.abs(sm[k].logL - sm[k - 1].logL) > 1.5) cutAt.push(k);
  // ---- flashes (lightning, a camera flash): a jump that comes back within 0.6 s is not a cut; its samples take
  // the exposure from before it, so the flash shows bright and the shot keeps its exposure
  const flash = new Uint8Array(sm.length);
  for (let c = 1; c < cutAt.length; c++) {
    const a = cutAt[c], b = c + 1 < cutAt.length ? cutAt[c + 1] : sm.length;
    if (b >= sm.length) continue;
    if (sm[b].t - sm[a].t <= 0.6 && Math.abs(sm[b].logL - sm[a - 1].logL) < 1.0) {
      for (let k = a; k < b; k++) flash[k] = 1;
      cutAt[c] = -1; cutAt[c + 1] = -1; c++;
    }
  }
  cutAt = cutAt.filter((x) => x >= 0);
  for (let k = 1; k < sm.length; k++) if (flash[k]) { sm[k].logK = sm[k - 1].logK; sm[k].logN = sm[k - 1].logN; }
  // brief excursions that are not big enough for a cut: a +-0.5 s median within the shot (applied below)
  const shotIdx = sm.map((_, k) => { let c = 0; while (c + 1 < cutAt.length && cutAt[c + 1] <= k) c++; return c; });
  const med = (field) => sm.map((x, k) => {
    const v = [];
    for (let q = k; q >= 0 && shotIdx[q] === shotIdx[k] && x.t - sm[q].t <= 0.5; q--) v.push(sm[q][field]);
    for (let q = k + 1; q < sm.length && shotIdx[q] === shotIdx[k] && sm[q].t - x.t <= 0.5; q++) v.push(sm[q][field]);
    return median(v);
  });
  { const mk = med('logK'), mn = med('logN'); sm.forEach((x, k) => { x.logK = mk[k]; x.logN = mn[k]; }); }
  // ---- smooth within each shot (forward, asymmetric)
  const smoothOf = (field) => {
    const out = new Array(sm.length);
    for (let c = 0; c < cutAt.length; c++) {
      const a = cutAt[c], b = c + 1 < cutAt.length ? cutAt[c + 1] : sm.length;
      // start of a shot: the shot's first second decides (no adaptation visible right after a cut)
      const head = sm.slice(a, b).filter((x) => x.t - sm[a].t <= 1.0).map((x) => x[field]);
      let cur = median(head.length ? head : [sm[a][field]]);
      out[a] = cur;
      for (let k = a + 1; k < b; k++) {
        const dt = Math.max(1e-3, sm[k].t - sm[k - 1].t), tgt = sm[k][field];
        const tau = tgt < cur ? 0.35 : 1.0;                       // darken fast, brighten slowly
        cur += (tgt - cur) * (1 - Math.exp(-dt / tau));
        out[k] = cur;
      }
    }
    return out;
  };
  const smooth = smoothOf('logK'), smoothN = smoothOf('logN');
  // ---- per frame: interpolate in time within the shot, divide out the frame's own camera gain
  const shotOfSample = sm.map((_, k) => { let c = 0; while (c + 1 < cutAt.length && cutAt[c + 1] <= k) c++; return c; });
  const frameShot = new Int32Array(n);
  const logKf = new Float64Array(n), logNf = new Float64Array(n);
  let k = 0;
  for (let i = 0; i < n; i++) {
    const t = timesSec[i];
    while (k + 1 < sm.length && sm[k + 1].i <= i) k++;
    let v, vn;
    if (!sm.length) { v = Math.log2(S.mid / 0.18); vn = 0; }
    else if (k + 1 < sm.length && shotOfSample[k + 1] === shotOfSample[k] && sm[k].i <= i) {
      const f = Math.max(0, Math.min(1, (t - sm[k].t) / Math.max(1e-6, sm[k + 1].t - sm[k].t)));
      v = smooth[k] + (smooth[k + 1] - smooth[k]) * f;
      vn = smoothN[k] + (smoothN[k + 1] - smoothN[k]) * f;
    } else { v = smooth[Math.min(k, sm.length - 1)]; vn = smoothN[Math.min(k, sm.length - 1)]; }
    logNf[i] = vn;
    // frames before the first sample of a new shot (between samples, across a cut) take the new shot from the cut frame on
    frameShot[i] = sm.length ? shotOfSample[Math.min(k, sm.length - 1)] : 0;
    logKf[i] = v;
  }
  // a cut between two samples: find the frame where the camera exposure / content jumps is not possible without
  // reading every frame; the new shot's exposure starts at the first sample of the new shot (at most one sample
  // interval late), and the frames in between keep the previous shot's (no blend across a cut).
  // ---- white balance smoothing within shots (+-0.5 s median per channel)
  const neutral = neutral0.map((_, i) => {
    const lo = timesSec[i] - 0.5, hi = timesSec[i] + 0.5;
    const pick = [];
    for (let j = Math.max(0, i - 60); j < Math.min(n, i + 61); j++) if (timesSec[j] >= lo && timesSec[j] <= hi && frameShot[j] === frameShot[i]) pick.push(neutral0[j]);
    return [0, 1, 2].map((c) => median(pick.map((p) => p[c])));
  });
  const iso = median(exps.filter(Boolean).map((e) => e.iso)) || 100;
  return {
    v: 1, settings: S, haveExposureMetadata: haveExp,
    logKabs: Array.from(logKf), logNight: Array.from(logNf), neutral, gains: exps.map((e) => (e ? e.gain : 1)),
    shots: cutAt.length, cutSamples: cutAt.map((c) => sm[c] && sm[c].i).filter((x) => x !== undefined),
    noise: noiseSettings(iso), iso,
    summary: {
      mid: sm.length ? Math.round(median(sm.map((x) => x.mid)) * 10) / 10 : S.mid,
      sceneKeyCdm2: haveExp && sm.length ? Math.round(median(sm.map((x) => x.L)) * 100) / 100 : null,
      shots: cutAt.length, iso,
      brightLimitStops: sm.length ? Math.round(median(sm.map((x) => x.capStops)) * 100) / 100 : 0,
      flashes: flash.reduce((a, v, k) => a + (v && !flash[k - 1] ? 1 : 0), 0),
    },
  };
}

// White balance with the manual warmth / tint: warmer = less blue, more red (in the neutral)
function adjustNeutral(n, man) {
  const w = man.warmth || 0, t = man.tint || 0;
  if (!w && !t) return n;
  return [n[0] / Math.pow(2, 0.25 * w), n[1] / Math.pow(2, -0.15 * t), n[2] / Math.pow(2, -0.25 * w)];
}

// Parameters for developing frame i.
function frameParams(plan, cam, meta, i, manual = MANUAL_ZERO) {
  const man = { ...MANUAL_ZERO, ...(manual || {}) };
  const S = plan.settings;
  const n = adjustNeutral(plan.neutral[i], man);
  const ct = dev.colorTransform(cam, n);
  const bl = Array.isArray(meta.dynamicBlackLevel) && meta.dynamicBlackLevel.length >= 1 ? meta.dynamicBlackLevel.map(Number) : cam.blackLevel;
  const black = [0, 1, 2, 3].map((s) => Number(bl[s % bl.length]) || 0);
  const white = Number(meta.dynamicWhiteLevel) > 0 ? Number(meta.dynamicWhiteLevel) : cam.whiteLevel;
  // the automatic look: overall brightness (MCRAW_BRIGHTNESS_EV) plus the manual exposure
  const ev = Number.isFinite(Number(S.ev)) ? Number(S.ev) : -0.2;
  const K = Math.pow(2, plan.logKabs[i] + ev + (man.exposure || 0)) / plan.gains[i];
  const peak = Number(S.peak) || 1000;
  return {
    cfa: cam.cfa, black, white, gains: ct.gains, M: ct.M, cct: Math.round(ct.cct),
    grade: {
      K, peak, knee: 0.45 * peak, mid: S.mid, toe: 0.02, night: Math.pow(2, (plan.logNight && plan.logNight[i]) || 0),
      contrast: man.contrast || 0, shadows: man.shadows || 0, highlights: man.highlights || 0,
      shadowContrast: Number(S.shadowContrast) > 0 ? Number(S.shadowContrast) : 1.14,
      sat: man.saturation === undefined ? 1 : Number(man.saturation), vib: S.vib,
    },
    sharpen: plan.noise.sharpen, sharpenThreshold: plan.noise.sharpenThreshold, chromaDenoise: plan.noise.chromaDenoise,
    chromaRadius: plan.noise.chromaRadius || 0,
    // Dehaze slider 0..1 (0 = off)
    dehaze: Math.max(0, Math.min(1, Number(man.dehaze) || 0)),
  };
}

// The scene brightness (log2) of one analysed frame, as the cut detection sees it
function sampleLogL(cam, meta, stats) {
  const key = stats.keyTrim || stats.key, e = frameExposure(meta, cam);
  return e ? Math.log2(Math.max(absLum(key, e), 1e-4)) : Math.log2(Math.max(key, 1e-6));
}

// For the analysis: colour transform and levels without exposure
function analysisParams(cam, meta) {
  const n = Array.isArray(meta.asShotNeutral) ? meta.asShotNeutral.slice(0, 3).map(Number) : [1, 1, 1];
  const ct = dev.colorTransform(cam, n);
  const bl = Array.isArray(meta.dynamicBlackLevel) && meta.dynamicBlackLevel.length ? meta.dynamicBlackLevel.map(Number) : cam.blackLevel;
  return { cfa: cam.cfa, black: [0, 1, 2, 3].map((s) => Number(bl[s % bl.length]) || 0), white: Number(meta.dynamicWhiteLevel) > 0 ? Number(meta.dynamicWhiteLevel) : cam.whiteLevel, gains: ct.gains, M: ct.M };
}

module.exports = { buildPlan, sampleLogL, frameParams, analysisParams, frameExposure, absLum, midFor, noiseSettings, DEFAULTS, MANUAL_ZERO };
