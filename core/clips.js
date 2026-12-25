'use strict';
// Importing a clip: probe, HDR10+ metadata, preview. Results are cached per
// file (path + size + modified time), so reopening a session is instant.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const log = require('./log');
const probe = require('./probe');
const proxy = require('./proxy');
const h10 = require('./hdr10plus');
const wave = require('./wave');
const dovi = require('./dovi');
const raw = require('./rawimport');

const CACHE_VERSION = 2;   // 2: previews tone-mapped against a fixed 1000-nit reference

// The clip's frames are the frames ffmpeg decodes (that is what the preview and
// the export see). If the file lists frames that never come out of the decoder
// (damaged, or never meant to be shown), the clip's frame list, timing and
// HDR10+ entries are made to match the decoded frames. Changes `c` in place.
// Keeps only the Dolby Vision RPUs of the frames that decode.
function cutDroppedRpu(c, dir) {
  const d = c.info.droppedListed;
  const nals = dovi.readNals(c.doviRpu);
  if (!d || nals.length !== d.listed || d.keepIdx.length === d.listed) return;
  c.doviRpu = dovi.writeNals(d.keepIdx.map((i) => nals[i]), path.join(dir, 'dovi.decoded.rpu'));
  log.info(`${path.basename(c.file)}: Dolby Vision of the ${d.listed - d.keepIdx.length} undecodable frame(s) removed, ${d.keepIdx.length} left`);
}

async function matchDecodedFrames(paths, c, dir, onProgress) {
  const info = c.info;
  if (info.decodeChecked) return false;
  info.decodeChecked = true;
  const P = info.listedTimes || info.times; // every listed frame (hidden ones too; HDR10+ has an entry for each)
  if (!c.proxy || c.proxy.times.length >= P.length) return true; // normal case: every listed frame decodes
  const name = path.basename(c.file);
  log.warn(`${name}: the file lists ${P.length} frames but only ${c.proxy.times.length} decode. Finding which ones...`);
  onProgress({ stage: 'Checking frames', frac: 0.5 });
  const D = await proxy.withHwFallback(paths, 'Frame check', (hw) => probe.decodedTimes(paths, info.path, hw));
  // match every decoded frame to the listed frame with the same timestamp
  const tol = 0.0005;
  const keepIdx = [];
  let j = 0, unmatched = 0;
  for (const t of D) {
    while (j < P.length && P[j] < t - tol) j++;
    if (j < P.length && Math.abs(P[j] - t) <= tol) { keepIdx.push(j); j++; } else unmatched++;
  }
  const dropped = [];
  { let k = 0; for (let i = 0; i < P.length; i++) { if (keepIdx[k] === i) k++; else dropped.push(i); } }
  log.warn(`${name}: ${dropped.length} listed frame(s) never decode (positions ${dropped.slice(0, 20).join(', ')}${dropped.length > 20 ? ', ...' : ''}); the clip uses the ${D.length} decoded frames`);
  if (unmatched) log.warn(`${name}: ${unmatched} decoded frame(s) have no listed timestamp; their own timestamps are used`);
  // HDR10+ has one entry per listed frame: drop the entries of frames that never decode
  if (c.hdr10plusJson && !unmatched) {
    const n = h10.count(c.hdr10plusJson);
    if (n === P.length && dropped.length) {
      const ranges = [];
      for (const i of keepIdx) { const l = ranges[ranges.length - 1]; if (l && i === l[1] + 1) l[1] = i; else ranges.push([i, i]); }
      c.hdr10plusJson = await h10.cutToRanges(paths, c.hdr10plusJson, n, ranges, path.join(dir, 'hdr10plus.decoded.json'));
      log.info(`${name}: HDR10+ entries of the ${dropped.length} undecodable frame(s) removed, ${h10.count(c.hdr10plusJson)} left`);
    } else if (n !== D.length) {
      log.warn(`${name}: HDR10+ has ${n} entries for ${P.length} listed / ${D.length} decoded frames; it will be matched by length at export`);
    }
  }
  // Dolby Vision too has one RPU per listed frame
  info.droppedListed = unmatched ? null : { keepIdx, listed: P.length };
  if (c.doviRpu && !unmatched) cutDroppedRpu(c, dir);
  info.times = D;
  info.listedTimes = null;
  info.nFrames = D.length;
  info.listedFrames = P.length;
  info.duration = D[D.length - 1] - D[0] + info.lastDur;
  info.avgFps = info.nFrames / info.duration;
  return true;
}

// A file's older cache folders (an older app version or settings) are removed when it gets a new one: a raw
// clip's lossless developed copy is large.
function removeStaleCaches(paths, file, dir) {
  const root = path.join(paths.workDir, 'cache');
  let names = [];
  try { names = fs.readdirSync(root); } catch (_) { return; }
  const me = path.resolve(file);
  for (const nm of names) {
    const d = path.join(root, nm);
    if (d === dir) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(d, 'clip.json'), 'utf8'));
      if (j && j.file && path.resolve(j.file) === me) { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); log.info(`Removed the old preview folder of ${file}: ${d}`); }
    } catch (_) { /* not a clip folder, or in use */ }
  }
}

// Every saved-data folder of a file (its preview, waveform, HDR10+ / Dolby Vision copies, a raw clip's developed
// copy), whatever version or preview size made it
function cacheDirsOf(paths, file, longEdge) {
  const root = path.join(paths.workDir, 'cache');
  const me = path.resolve(file), out = new Set();
  try { const d = cacheDir(paths, file, longEdge); if (fs.existsSync(d)) out.add(d); } catch (_) { /* the file is gone */ }
  let names = [];
  try { names = fs.readdirSync(root); } catch (_) { return [...out]; }
  for (const nm of names) {
    const d = path.join(root, nm);
    try { const j = JSON.parse(fs.readFileSync(path.join(d, 'clip.json'), 'utf8')); if (j && j.file && path.resolve(j.file) === me) out.add(d); } catch (_) { /* not a finished clip folder */ }
  }
  return [...out];
}
function dirBytes(d) {
  let n = 0;
  let list = [];
  try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return 0; }
  for (const e of list) {
    const p = path.join(d, e.name);
    try { n += e.isDirectory() ? dirBytes(p) : fs.statSync(p).size; } catch (_) { /* gone */ }
  }
  return n;
}
function cacheBytes(paths, file, longEdge) { return cacheDirsOf(paths, file, longEdge).reduce((s, d) => s + dirBytes(d), 0); }
// -> { bytes freed, failed: folders that could not be deleted (in use) }
function deleteCache(paths, file, longEdge) {
  let bytes = 0; const failed = [];
  for (const d of cacheDirsOf(paths, file, longEdge)) {
    const b = dirBytes(d);
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); bytes += b; log.info(`Deleted the saved data of ${file}: ${d} (${(b / 1e6).toFixed(1)} MB)`); } catch (e) { failed.push(d); log.warn(`Could not delete ${d}: ${e.message}`); }
  }
  return { bytes, failed: failed.length };
}

function cacheDir(paths, file, longEdge) {
  const st = fs.statSync(file);
  const key = crypto.createHash('sha1')
    .update(`${CACHE_VERSION}|${path.resolve(file)}|${st.size}|${st.mtimeMs}|${longEdge}`).digest('hex').slice(0, 16);
  return path.join(paths.workDir, 'cache', key);
}

// HEVC bits per pixel for raw clips' "match the source" export bitrate (0.12 = about 30 Mbit/s at 4K 30 fps)
function rawBpp(paths) { const v = Number(((paths && paths.cfg) || {}).MCRAW_EXPORT_BPP); return v > 0 ? v : 0.3; }
// the export bitrate of a developed RAW clip (its copy is lossless: its own bitrate means nothing for the export)
function rawBitrate(paths, info) { info.rawDeveloped = true; return Math.round(info.width * info.height * (info.avgFps || 30) * rawBpp(paths)); }

// The .env settings of the stabilization
function stabSettingsOf(paths) {
  const c = (paths && paths.cfg) || {};
  const crop = Number(c.MCRAW_STAB_CROP), sm = Number(c.MCRAW_STAB_SMOOTH);
  return { crop: crop > 0.5 && crop < 1 ? crop : 0.9, smooth: sm > 0 ? sm : 0.5 };
}

// The .env settings of the MotionCam RAW import
function rawSettings(paths) {
  const c = (paths && paths.cfg) || {};
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  const s = { peak: num(c.MCRAW_PEAK_NITS, 300), mid: num(c.MCRAW_MID_NITS, 36) };
  const bn = Number(c.MCRAW_BRIGHT_NITS);
  if (Number.isFinite(bn) && bn > 0) s.bright = Math.min(1, bn / s.peak);
  const sc = Number(c.MCRAW_SHADOW_CONTRAST);
  s.shadowContrast = Number.isFinite(sc) && sc >= 0.5 && sc <= 2 ? sc : 1.14;
  const ev = Number(c.MCRAW_BRIGHTNESS_EV);
  s.ev = Number.isFinite(ev) && Math.abs(ev) <= 3 ? ev : -0.2;
  const vib = Number(c.MCRAW_VIBRANCE);
  s.vib = Number.isFinite(vib) && vib >= 0 ? vib : 0.12;
  const w = Math.round(Number(c.MCRAW_THREADS) || 0);
  if (w > 0) s.workers = w;
  return s;
}

// A MotionCam RAW clip: developed (automatic grade + the Grade panel's changes) into a lossless HDR10 master,
// which then stands in for the clip everywhere (preview, export). c.file stays the .mcraw.
// grade: the Grade panel's values (undefined = keep the clip's current ones, null = automatic only).
// stab: stabilize from the gyroscope (undefined = keep the clip's current choice).
// An HDR clip's preview made before it was tagged sRGB (see proxy.js): made again from the clip (the same picture;
// on Windows in HDR mode it is now shown like the Grade panel's still instead of with lifted shadows)
async function upgradePreview(paths, c, dir, longEdge, onProgress) {
  if (!(c.info.isPQ || c.info.isHLG) || (c.proxy.tag || 0) >= proxy.PREVIEW_TAG) return false;
  onProgress({ stage: 'Updating the preview', frac: 0 });
  const nf = path.join(dir, `proxy_t${proxy.PREVIEW_TAG}_${Date.now().toString(36)}.mp4`);
  let px = await proxy.makeProxy(paths, c.info, nf, longEdge, (f) => onProgress({ stage: 'Updating the preview', frac: f }));
  px = await proxy.addProxyAudio(paths, c.info, px);
  const old = c.proxy.file;
  c.proxy = px;
  try { fs.rmSync(old, { force: true }); } catch (_) { /* still open: left */ }
  log.info(`${path.basename(c.file)}: preview made again with the sRGB tag (${nf})`);
  return true;
}

async function importRaw(paths, file, longEdge, onProgress, { fresh = false, grade, stab } = {}) {
  const dir = cacheDir(paths, file, longEdge);
  const meta = path.join(dir, 'clip.json');
  if (fresh && fs.existsSync(dir)) {
    log.info(`Developing ${file} again: removing ${dir}`);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  let old = null;
  try { old = JSON.parse(fs.readFileSync(meta, 'utf8')); } catch (_) { /* first time */ }
  const manual = grade !== undefined ? (grade || null) : (old && old.grade) || null;
  const stabilize = stab !== undefined ? !!stab : !!(old && old.stab);
  const settings = rawSettings(paths), stabSettings = stabSettingsOf(paths);
  const key = JSON.stringify({ v: raw.RAW_VERSION, manual, settings, stab: stabilize ? stabSettings : null });
  if (old && old.rawKey === key && old.info && fs.existsSync(old.info.path) && old.proxy && fs.existsSync(old.proxy.file)) {
    log.info(`Using the developed raw clip ${file} (${dir})`);
    old.info.videoBitrate = rawBitrate(paths, old.info); // as the current setting says
    if (await upgradePreview(paths, old, dir, longEdge, onProgress)) fs.writeFileSync(meta, JSON.stringify(old));
    onProgress({ stage: 'ready', frac: 1 });
    return old;
  }
  fs.mkdirSync(dir, { recursive: true });
  log.info(`${path.basename(file)}: developing the MotionCam RAW clip (${manual ? `grade ${JSON.stringify(manual)}` : 'automatic grade'}; ` +
    `peak ${settings.peak} nits, scene average ${settings.mid} nits, vibrance ${settings.vib})`);
  // developed at reduced size (4x4 or 2x2 sensor cells per pixel, enough for the preview: 3-9x less work): the preview
  // and the Grade panel come from it; the full-size master is made when an export needs it (ensureFull)
  const cell = raw.previewCell(file, longEdge);
  const r = await raw.develop(paths, file, path.join(dir, 'raw'), { manual, settings, stabilize, stabSettings, onProgress, cell });
  onProgress({ stage: 'Reading the developed clip', frac: 0 });
  const info = await probe.probeClip(paths, r.master);
  if (!info.nFrames) throw new Error(`The developed clip of ${file} has no frames`);
  // the clip's size everywhere (crop, zoom, blur boxes, export) is the full size; only this file is smaller
  info.half = { w: info.width, h: info.height, cell };
  info.width = info.dispW = r.width; info.height = info.dispH = r.height;
  info.decodeChecked = true;                         // the master is written by this app: every frame decodes
  info.knownCuts = (r.plan.cutSamples || []).slice(1); // exact cuts from the automatic grade (used for Dolby Vision scenes)
  // the developed copy is lossless (its own bitrate means nothing for the export): the export's "match the source"
  // bitrate for a raw clip is that of a high-quality HEVC recording of the same size and frame rate
  info.videoBitrate = rawBitrate(paths, info);
  // a new preview file for every grade (the old one may still be open in the preview)
  const pxFile = path.join(dir, `proxy_${crypto.createHash('sha1').update(r.master).digest('hex').slice(0, 8)}.mp4`);
  let px = await proxy.makeProxy(paths, info, pxFile, longEdge, (f) => onProgress({ stage: 'Making preview', frac: f }));
  onProgress({ stage: 'Adding sound to the preview', frac: 1 });
  px = await proxy.addProxyAudio(paths, info, px);
  for (const f of fs.readdirSync(dir)) {
    if (/^proxy_.*\.mp4$/.test(f) && path.join(dir, f) !== px.file) { try { fs.rmSync(path.join(dir, f), { force: true }); } catch (_) { /* still open: next time */ } }
  }
  onProgress({ stage: 'Reading the sound', frac: 1 });
  const waveFile = await wave.makeWave(paths, info, path.join(dir, 'wave.json'));
  const s = r.plan.summary || {};
  const clip = {
    file, info, proxy: px, wave: waveFile, hdr10plusJson: null, doviRpu: null, cache: dir,
    raw: { width: r.width, height: r.height, frames: r.frames, fps: r.fps, maxCLL: r.maxCLL, maxFALL: r.maxFALL, shots: r.plan.shots,
      iso: r.plan.iso, mid: s.mid, sceneCdm2: s.sceneKeyCdm2, exposureMetadata: r.plan.haveExposureMetadata, peak: settings.peak,
      brightLimitStops: s.brightLimitStops || 0, flashes: s.flashes || 0,
      motion: raw.motionInfo(file), stab: r.stab || null, sensorW: r.sensorW || null, sensorH: r.sensorH || null, cell },
    grade: manual, stab: stabilize, rawKey: key,
  };
  fs.writeFileSync(meta, JSON.stringify(clip));
  onProgress({ stage: 'ready', frac: 1 });
  return clip;
}

// A RAW clip developed at half size (the import): its full-size master, developed now with the same grade (the export
// needs it). The clip's info then points at it. -> true if it was made
async function ensureFull(paths, c, onProgress = () => {}) {
  if (!c || !c.raw || !c.info || !c.info.half) return false;
  const r = await raw.develop(paths, c.file, path.join(c.cache, 'raw'), {
    manual: c.grade || null, settings: rawSettings(paths), stabilize: !!c.stab, stabSettings: stabSettingsOf(paths), onProgress });
  const info = await probe.probeClip(paths, r.master);
  if (info.nFrames !== c.info.nFrames || info.width !== c.info.width || info.height !== c.info.height) {
    throw new Error(`${path.basename(c.file)}: the full-size development (${info.width}x${info.height}, ${info.nFrames} frames) does not match its preview (${c.info.width}x${c.info.height}, ${c.info.nFrames} frames)`);
  }
  info.decodeChecked = true;
  info.knownCuts = c.info.knownCuts;
  info.videoBitrate = rawBitrate(paths, info);
  c.info = info;
  try { fs.writeFileSync(path.join(c.cache, 'clip.json'), JSON.stringify(c)); } catch (e) { log.warn(`Could not save ${c.cache}: ${e.message}`); }
  return true;
}

// fresh = forget the cached preview and read everything again
async function importClip(paths, file, longEdge, onProgress = () => {}, { fresh = false, grade, stab } = {}) {
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  removeStaleCaches(paths, file, cacheDir(paths, file, longEdge));
  if (raw.isRaw(file)) return importRaw(paths, file, longEdge, onProgress, { fresh, grade, stab });
  const dir = cacheDir(paths, file, longEdge);
  const meta = path.join(dir, 'clip.json');
  if (fresh && fs.existsSync(dir)) {
    log.info(`Rebuilding the preview of ${file}: removing ${dir}`);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  if (fs.existsSync(meta)) {
    try {
      const c = JSON.parse(fs.readFileSync(meta, 'utf8'));
      if (fs.existsSync(c.proxy.file) && (!c.hdr10plusJson || fs.existsSync(c.hdr10plusJson)) && (!c.doviRpu || fs.existsSync(c.doviRpu))) {
        log.info(`Using cached preview for ${file} (${dir})`);
        let upd = false;
        // HDR10+ could not be read last time (e.g. hdr10plus_tool was not set up yet): try again
        if (c.info.hasHdr10Plus && !c.hdr10plusJson) {
          onProgress({ stage: 'Reading HDR10+ metadata', frac: 0.3 });
          c.hdr10plusJson = await h10.extract(paths, file, path.join(dir, 'hdr10plus.json'));
          if (c.hdr10plusJson) { log.info(`${path.basename(file)}: HDR10+ metadata read now`); upd = true; }
        }
        // Dolby Vision: clips opened with older versions were never checked for it
        if (c.info.dvChecked === undefined) { Object.assign(c.info, await probe.dvInfo(paths, file)); upd = true; }
        if (c.info.dvProfile && c.info.dvProfile !== 5 && !c.doviRpu) {
          onProgress({ stage: 'Reading Dolby Vision metadata', frac: 0.35 });
          c.doviRpu = await dovi.extract(paths, c.info, path.join(dir, 'dovi.rpu'));
          // frames that never decode were found before; their Dolby Vision goes too
          if (c.doviRpu && c.info.listedFrames && c.info.droppedListed) cutDroppedRpu(c, dir);
          if (c.doviRpu) { log.info(`${path.basename(file)}: Dolby Vision metadata read now`); upd = true; }
        }
        // clips opened with older versions: check that every listed frame decodes
        if (!c.info.decodeChecked && await matchDecodedFrames(paths, c, dir, onProgress)) upd = true;
        // previews made by older versions have no sound / no waveform yet
        if (c.proxy.audio === undefined) {
          onProgress({ stage: 'Adding sound to the preview', frac: 0.5 });
          c.proxy = await proxy.addProxyAudio(paths, c.info, c.proxy); upd = true;
        }
        if (await upgradePreview(paths, c, dir, longEdge, onProgress)) upd = true;
        if (c.wave === undefined) {
          onProgress({ stage: 'Reading the sound', frac: 0.8 });
          c.wave = await wave.makeWave(paths, c.info, path.join(dir, 'wave.json')); upd = true;
        }
        if (upd) fs.writeFileSync(meta, JSON.stringify(c));
        onProgress({ stage: 'ready', frac: 1 });
        return c;
      }
    } catch (_) { /* rebuild */ }
  }
  fs.mkdirSync(dir, { recursive: true });
  onProgress({ stage: 'Reading video', frac: 0 });
  const info = await probe.probeClip(paths, file);
  if (!info.nFrames) throw new Error(`No video frames found in ${file}`);
  let hdr10plusJson = null;
  if (info.hasHdr10Plus) {
    onProgress({ stage: 'Reading HDR10+ metadata', frac: 0 });
    hdr10plusJson = await h10.extract(paths, file, path.join(dir, 'hdr10plus.json'));
    if (hdr10plusJson) {
      const n = h10.count(hdr10plusJson);
      if (n !== info.nFrames) log.warn(`${path.basename(file)}: HDR10+ has ${n} entries for ${info.nFrames} frames (will be matched at export)`);
    }
  }
  let doviRpu = null;
  if (info.dvProfile && info.dvProfile !== 5) {
    onProgress({ stage: 'Reading Dolby Vision metadata', frac: 0 });
    doviRpu = await dovi.extract(paths, info, path.join(dir, 'dovi.rpu'));
    if (doviRpu) {
      const n = dovi.count(doviRpu);
      if (n !== (info.listedTimes || info.times).length) log.warn(`${path.basename(file)}: Dolby Vision has ${n} frames for ${info.nFrames} frames (will be matched at export)`);
    }
  }
  let px = await proxy.makeProxy(paths, info, path.join(dir, 'proxy.mp4'), longEdge,
    (f) => onProgress({ stage: 'Making preview', frac: f }));
  onProgress({ stage: 'Adding sound to the preview', frac: 1 });
  // the frames that really decode decide the clip's frame list (before the sound is lined up to it)
  const pre = { file, info, proxy: px, hdr10plusJson, doviRpu };
  await matchDecodedFrames(paths, pre, dir, onProgress);
  hdr10plusJson = pre.hdr10plusJson;
  doviRpu = pre.doviRpu;
  px = await proxy.addProxyAudio(paths, info, px);
  onProgress({ stage: 'Reading the sound', frac: 1 });
  const waveFile = await wave.makeWave(paths, info, path.join(dir, 'wave.json'));
  const clip = { file, info, proxy: px, wave: waveFile, hdr10plusJson, doviRpu, cache: dir };
  fs.writeFileSync(meta, JSON.stringify(clip));
  onProgress({ stage: 'ready', frac: 1 });
  return clip;
}

// A still of a raw clip with the given grade (Grade panel preview), as an 8-bit SDR PNG like the preview.
async function rawStill(paths, c, frame, grade, outPng, size = {}) {
  return raw.stillPng(paths, c.file, path.join(c.cache, 'raw'), frame, grade || null, rawSettings(paths), outPng, { ...size, stabilize: !!c.stab, stabSettings: stabSettingsOf(paths), cell: (c.raw && c.raw.cell) || 2 });
}

module.exports = { cacheBytes, deleteCache, cacheDirsOf, importClip, matchDecodedFrames, rawStill, rawSettings, ensureFull };
