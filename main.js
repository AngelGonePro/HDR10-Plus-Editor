'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const config = require('./core/config');
const log = require('./core/log');
const proc = require('./core/proc');
const proxy = require('./core/proxy');
const clips = require('./core/clips');
const { Worker } = require('worker_threads');
const flashes = require('./core/flashes');
const { exportProject } = require('./core/export');

// Optional separate profile folder (lets automated tests start from a clean session)
if (process.env.HDRCE_USER_DATA) app.setPath('userData', process.env.HDRCE_USER_DATA);

let win = null;
let paths = null;
const clipStore = new Map(); // file path -> imported clip (info + proxy)
// plate tracking runs on its own thread (core/trackWorker.js)
const trackStopFlag = new Int32Array(new SharedArrayBuffer(4));
let trackWorker = null;
let trackJob = null; // { id, file, trackId, resolve, reject }
let trackSeq = 0;
function getTrackWorker() {
  if (trackWorker) return trackWorker;
  const w = new Worker(path.join(__dirname, 'core', 'trackWorker.js'), { workerData: { stop: trackStopFlag.buffer } });
  w.on('message', (m) => {
    if (m.type === 'log') { log.write(m.level, m.msg); return; }
    if (!trackJob || m.id !== trackJob.id) return;
    if (m.type === 'boxes') send('track:boxes', { file: trackJob.file, trackId: trackJob.trackId, boxes: m.boxes });
    else if (m.type === 'done') { const j = trackJob; trackJob = null; j.resolve(m.res); }
    else if (m.type === 'error') { const j = trackJob; trackJob = null; j.reject(new Error(m.message)); }
  });
  const fail = (e) => {
    trackWorker = null;
    if (trackJob) { const j = trackJob; trackJob = null; j.reject(e instanceof Error ? e : new Error(`Tracking stopped unexpectedly (${e})`)); }
  };
  w.on('error', fail);
  w.on('exit', (code) => fail(`exit ${code}`));
  trackWorker = w;
  return w;
}

function loadPaths() {
  paths = config.resolved();
  log.init(paths.workDir);
  log.info(`Settings file: ${config.ENV_PATH}`);
  log.info(`Tools: ffmpeg=${paths.ffmpeg} ffprobe=${paths.ffprobe} nvencc=${paths.nvencc} hdr10plus_tool=${paths.hdr10plus} mkvmerge=${paths.mkvmerge} hwaccel=${paths.hwaccel}`);
  // below-normal priority for the heavy work (setting LOW_PRIORITY): this process runs the RAW development threads, and
  // the tools it starts (ffmpeg, NVEncC) get it too. The window (its own process) stays at normal priority.
  const low = config.load().LOW_PRIORITY !== 'off';
  proc.setLowPriority(low);
  try { require('os').setPriority(process.pid, low ? require('os').constants.priority.PRIORITY_BELOW_NORMAL : require('os').constants.priority.PRIORITY_NORMAL); } catch (e) { log.warn(`Priority not changed: ${e.message}`); }
  log.info(`Work priority: ${low ? 'below normal' : 'normal'}; RAW development threads: ${Number(config.load().MCRAW_THREADS) > 0 ? config.load().MCRAW_THREADS : `half the CPU (${Math.max(1, Math.floor(require('os').cpus().length / 2))})`}`);
}

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 940, minWidth: 1100, minHeight: 700,
    backgroundColor: '#111317',
    title: 'HDR10+ Clip Editor',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (process.env.HDRCE_DEVTOOLS) win.webContents.openDevTools({ mode: 'detach' });
}

log.bus.on('line', (l) => send('log:line', l));

// ---------- settings / tools ----------
ipcMain.handle('settings:get', () => ({ values: config.load(), envPath: config.ENV_PATH, logFile: log.path }));
ipcMain.handle('settings:save', (_e, values) => {
  config.save(values);
  loadPaths();
  return { values: config.load() };
});

async function checkTool(bin, args, re) {
  try {
    const r = await proc.capture(bin, args, { allowFail: true });
    const text = `${r.stdout}\n${r.stderrTail}`;
    const m = re ? re.exec(text) : null;
    return { ok: r.code === 0 || !!m, version: m ? m[0].trim() : text.split('\n').find((l) => l.trim()) || '' };
  } catch (e) {
    return { ok: false, version: e.message };
  }
}

ipcMain.handle('tools:check', async () => {
  const out = {
    ffmpeg: await checkTool(paths.ffmpeg, ['-hide_banner', '-version'], /ffmpeg version \S+/),
    ffprobe: await checkTool(paths.ffprobe, ['-hide_banner', '-version'], /ffprobe version \S+/),
    nvencc: await checkTool(paths.nvencc, ['--version'], /NVEncC[^\r\n]*/i),
    hdr10plus: await checkTool(paths.hdr10plus, ['--version'], /hdr10plus_tool \S+/),
    mkvmerge: await checkTool(paths.mkvmerge, ['--version'], /mkvmerge v\S+/),
    dovi: await checkTool(paths.dovi, ['--version'], /dovi_tool \S+/),
  };
  if (out.nvencc.ok) {
    const hw = await checkTool(paths.nvencc, ['--check-hw'], null);
    out.nvencc.gpu = hw.version;
  }
  log.info(`Tool check: ${JSON.stringify(out)}`);
  return out;
});

ipcMain.handle('dialog:pickFile', async (_e, { title, current }) => {
  const r = await dialog.showOpenDialog(win, { title, defaultPath: current || undefined, properties: ['openFile'] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dialog:pickFolder', async (_e, { title, current }) => {
  const r = await dialog.showOpenDialog(win, { title, defaultPath: current || undefined, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

// ---------- clips ----------
ipcMain.handle('dialog:openClips', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Add clips', properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Videos and MotionCam RAW', extensions: ['mp4', 'mov', 'mkv', 'm4v', 'hevc', 'mcraw', 'MP4', 'MOV', 'MCRAW'] },
      { name: 'MotionCam RAW', extensions: ['mcraw', 'MCRAW'] }, { name: 'All files', extensions: ['*'] }],
  });
  return r.canceled ? [] : r.filePaths;
});

function readWave(file) {
  try { return file ? JSON.parse(fs.readFileSync(file, 'utf8')) : null; } catch (_) { return null; }
}
function clientClip(c) {
  const i = c.info;
  return {
    file: c.file,
    name: path.basename(c.file),
    info: {
      width: i.width, height: i.height, dispW: i.dispW, dispH: i.dispH, rotation: i.rotation,
      nFrames: i.nFrames, duration: i.duration, avgFps: i.avgFps, nominalFps: i.nominalFps, colorTransfer: i.colorTransfer,
      isPQ: i.isPQ, isHLG: i.isHLG, hasHdr10Plus: i.hasHdr10Plus && !!c.hdr10plusJson, hdr10plusUnread: i.hasHdr10Plus && !c.hdr10plusJson, bitDepth: i.bitDepth,
      dvProfile: i.dvProfile || null, dvCompat: i.dvCompat ?? null, hasDolbyVision: !!c.doviRpu,
      dvUnread: !!i.dvProfile && i.dvProfile !== 5 && !c.doviRpu, dvUnsupported: i.dvProfile === 5,
      videoBitrate: i.videoBitrate, audio: i.audio.map((a) => `${a.codec} ${a.channels}ch`), times: i.times, lastDur: i.lastDur,
    },
    proxy: { url: pathToFileURL(c.proxy.file).href, w: c.proxy.w, h: c.proxy.h, times: c.proxy.times, audio: !!c.proxy.audio },
    wave: readWave(c.wave),
    raw: c.raw || null, grade: c.grade || null, stab: !!c.stab,
  };
}

let importChain = Promise.resolve();
ipcMain.handle('clip:import', (_e, file, opts) => {
  // one import at a time so several big clips don't fight for the GPU/CPU
  const job = importChain.then(async () => {
    const c = await clips.importClip(paths, file, Number(config.load().PROXY_WIDTH) || 960,
      (p) => send('clip:progress', { file, ...p }), { fresh: !!(opts && opts.fresh), grade: opts && 'grade' in opts ? opts.grade : undefined,
        stab: opts && 'stab' in opts ? !!opts.stab : undefined });
    clipStore.set(file, c);
    return clientClip(c);
  });
  importChain = job.catch(() => {});
  return job.catch((e) => { log.error(`Import failed for ${file}: ${e.message}`); throw e; });
});

// ---------- a removed clip's saved data ----------
ipcMain.handle('clip:cacheSize', (_e, files) => {
  const le = Number(config.load().PROXY_WIDTH) || 960, out = {};
  for (const f of files || []) out[f] = clips.cacheBytes(paths, f, le);
  return out;
});
ipcMain.handle('clip:deleteCache', (_e, file) => {
  // (the window only asks for clips that finished loading, so nothing is writing into these folders)
  clipStore.delete(file);
  return clips.deleteCache(paths, file, Number(config.load().PROXY_WIDTH) || 960);
});

// ---------- raw clips: the Grade panel's preview ----------
let stillSeq = 0;
ipcMain.handle('raw:still', async (_e, { file, frame, grade }) => {
  const c = clipStore.get(file);
  if (!c || !c.raw) throw new Error('Not a loaded MotionCam RAW clip');
  const out = path.join(c.cache, `grade_preview_${++stillSeq % 4}.png`);
  const r = await clips.rawStill(paths, c, frame, grade, out, { w: c.proxy.w, h: c.proxy.h });
  const t = Date.now();
  return { url: `${pathToFileURL(r.png).href}?t=${t}`, videoUrl: r.mp4 && fs.existsSync(r.mp4) ? `${pathToFileURL(r.mp4).href}?t=${t}` : null, ms: r.ms };
});

// ---------- tracking ----------
ipcMain.handle('track:run', (_e, { file, trackId, startFrame, box, dir, stopFrame }) => {
  const c = clipStore.get(file);
  if (!c) throw new Error('Clip is not loaded');
  if (trackJob) throw new Error('A plate is already being tracked');
  Atomics.store(trackStopFlag, 0, 0);
  const id = ++trackSeq;
  return new Promise((resolve, reject) => {
    trackJob = { id, file, trackId, resolve, reject };
    getTrackWorker().postMessage({ type: 'track', id, paths, proxy: c.proxy, startFrame, box, dir, stopFrame });
  });
});
ipcMain.handle('track:stop', () => { Atomics.store(trackStopFlag, 0, 1); return true; });

// ---------- lightning finder ----------
ipcMain.handle('clip:findFlashes', async (_e, { file }) => {
  const c = clipStore.get(file);
  if (!c) throw new Error('Clip is not loaded');
  const cfg = config.load();
  const r = await flashes.findFlashes(paths, c.proxy, { threshold: Number(cfg.FLASH_THRESHOLD) || 15, fps: c.info.avgFps },
    (f) => send('flash:progress', { file, frac: f }));
  return { events: r.events, before: Number(cfg.FLASH_BEFORE_SEC) || 0.3, after: Number(cfg.FLASH_AFTER_SEC) || 0.7 };
});

// ---------- export ----------
ipcMain.handle('dialog:saveExport', async (_e, { defaultName, container }) => {
  const cfg = config.load();
  const firstDir = clipStore.size ? path.dirname([...clipStore.keys()][0]) : app.getPath('videos');
  const dir = cfg.OUTPUT_DIR || firstDir;
  const ext = container === 'mkv' ? 'mkv' : 'mp4';
  const r = await dialog.showSaveDialog(win, {
    title: 'Export video', defaultPath: path.join(dir, `${defaultName}.${ext}`),
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  });
  return r.canceled ? null : r.filePath;
});

// RAW clips are developed at half size when they are loaded (the preview); an export needs them at full size: developed
// here first, once (kept until the grade changes)
async function ensureFullMasters(project, report) {
  const raws = [...new Set(project.clips.map((pc) => pc.file))].map((f) => clipStore.get(f)).filter((c) => c && c.info && c.info.half);
  for (let k = 0; k < raws.length; k++) {
    const c = raws[k];
    log.info(`${path.basename(c.file)}: developing at full size for the export`);
    await clips.ensureFull(paths, c, (p) => report({ stage: `Developing RAW clip ${k + 1} of ${raws.length} at full size (${path.basename(c.file)}): ${p.stage || ''}`, overall: (k + (p.frac || 0)) / raws.length }));
  }
}

// the renderer's project -> the clips the export works on
function fullProject(project) {
  return {
    clips: project.clips.map((pc) => {
      const c = clipStore.get(pc.file);
      if (!c) throw new Error(`Clip not loaded: ${pc.file}`);
      return { info: c.info, removed: pc.removed, tracks: pc.tracks, speeds: pc.speeds || [], transIn: pc.transIn || null, rot: pc.rot || 0, crop: pc.crop || null, zooms: Array.isArray(pc.zooms) ? pc.zooms : [], hdr10plusJson: c.hdr10plusJson, doviRpu: c.doviRpu || null, cache: c.cache || null };
    }),
  };
}

ipcMain.handle('export:run', async (_e, { project, settings, outPath }) => {
  await ensureFullMasters(project, (p) => send('export:progress', p));
  const full = fullProject(project);
  // remember the export choices as the new defaults
  config.save({
    ENCODER: settings.encoder, BLUR_STRENGTH: String(settings.blurStrength), BLUR_STYLE: settings.blurStyle,
    BOX_PADDING: String(settings.padPct), OUTPUT_CONTAINER: settings.container, OUTPUT_HEIGHT: String(settings.outHeight), OUTPUT_CUSTOM_W: String(settings.outW || ''), OUTPUT_CUSTOM_H: String(settings.outH || ''), TRIM_BARS: settings.trimBars ? 'on' : 'off',
    BITRATE_MODE: settings.bitrateMode, BITRATE_KBPS: String(settings.bitrateKbps), OUTPUT_DIR: path.dirname(outPath),
    SLOW_AUDIO: settings.slowAudio || 'stretch', FPS_MODE: settings.fpsMode || 'keep', DV_GENERATE: settings.dvGenerate ? 'on' : 'off',
    HDR10PLUS_KEEP: settings.h10Keep === false ? 'off' : 'on', HDR10PLUS_GENERATE: settings.h10Generate ? 'on' : 'off',
  });
  paths = config.resolved();
  const s = { ...settings, nvenccPreset: config.load().NVENCC_PRESET, audioKbps: Number(config.load().AUDIO_BITRATE_KBPS) || 0, dvMeasureStep: Number(config.load().DV_MEASURE_STEP) || 1, tenBit: config.load().EXPORT_10BIT !== 'off', deband: config.load().DEBAND, cleanup: config.load().CLEANUP };
  return exportProject(paths, full, s, outPath, (p) => send('export:progress', p));
});
ipcMain.handle('export:cancel', () => { proc.cancelAll(); return true; });

// ---------- transition preview ----------
// The stretch around one transition (the end of one clip, the transition, the start of
// the next: project = those two clips, already cut down to that stretch by the
// renderer), rendered by the real export - same grade, blur, crop, zoom, slow motion and
// transition as the final video - at 720p, then made into a preview video (tone-mapped
// like the clip previews, with sound). Kept by a hash of everything that goes into it.
// Quick transition preview: from the clips' preview videos, in a worker thread (core/quickworker.js), a second
// or two; crop, zoom over time, turning, cuts, slow motion and the transition as the editor shows them.
// sides: [{ file (the clip), rot, frames: [{ f, d, b }] }] from the renderer. Kept by a hash.
ipcMain.handle('transition:quick', async (_e, { sides, trans }) => {
  const full = sides.map((s) => {
    const c = clipStore.get(s.file);
    if (!c || !c.proxy) throw new Error(`Clip not loaded: ${s.file}`);
    return { file: c.proxy.file, times: c.proxy.times, w: c.proxy.w, h: c.proxy.h, rot: s.rot || 0, frames: s.frames, hdr: !!(c.info.isPQ || c.info.isHLG) };
  });
  const key = require('crypto').createHash('sha1').update(JSON.stringify({ v: 1, full: full.map((x) => ({ ...x, times: undefined, mt: fs.statSync(x.file).mtimeMs })), trans })).digest('hex').slice(0, 16);
  const dir = path.join(paths.workDir, 'transitions');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `q_${key}.mp4`), meta = out + '.json';
  if (fs.existsSync(out) && fs.existsSync(meta)) return { url: `${pathToFileURL(out).href}?k=${key}`, ...JSON.parse(fs.readFileSync(meta, 'utf8')), cached: true };
  const { Worker } = require('worker_threads');
  const tmp = out + '.part.mp4';
  const r = await new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, 'core', 'quickworker.js'), { workerData: { ffmpeg: paths.ffmpeg, out: tmp, fps: 30, width: 640, trans: trans || null, sides: full, tags: full[0].hdr ? proxy.PREVIEW_TAGS : [] } });
    w.on('message', (m) => {
      if (m.progress !== undefined) send('transition:progress', { stage: 'Making the quick preview', overall: m.progress });
      else if (m.error) reject(new Error(m.error));
      else if (m.done) resolve(m);
    });
    w.on('error', reject);
    w.on('exit', (code) => { if (code) reject(new Error(`quick preview stopped (${code})`)); });
  });
  fs.renameSync(tmp, out);
  const info = { secs: r.secs, band: r.band };
  fs.writeFileSync(meta, JSON.stringify(info));
  log.info(`Quick transition preview: ${full.map((x) => path.basename(x.file)).join(' -> ')}, ${r.secs.toFixed(1)} s at ${r.size.join('x')}, made in ${(r.ms / 1000).toFixed(1)} s`);
  return { url: `${pathToFileURL(out).href}?k=${key}`, ...info, cached: false };
});

// One render at a time; a request still waiting when a newer one comes is dropped
// (answered { stale: true }), so clicking through lengths doesn't queue up renders.
let tpChain = Promise.resolve(), tpLatest = 0;
ipcMain.handle('transition:preview', (_e, args) => {
  const id = ++tpLatest;
  const run = tpChain.then(() => (id === tpLatest ? makeTransitionPreview(args) : { stale: true }));
  tpChain = run.catch(() => {});
  return run;
});
async function makeTransitionPreview({ project, settings }) {
  const s0 = settings || {};
  const custom = Number(s0.outHeight) === -1 && s0.outW > 0 && s0.outH > 0;
  const k = custom ? 720 / Math.min(s0.outW, s0.outH) : 1;
  const ev = (n) => Math.max(2, Math.round(n / 2) * 2);
  const s = {
    ...s0, outHeight: custom ? -1 : 720, outW: custom ? ev(s0.outW * k) : 0, outH: custom ? ev(s0.outH * k) : 0,
    container: 'mp4', bitrateMode: 'fixed', bitrateKbps: 8000, dvGenerate: false, h10Generate: false, h10Keep: false,
    nvenccPreset: config.load().NVENCC_PRESET, audioKbps: 160, dvMeasureStep: 4, tenBit: config.load().EXPORT_10BIT !== 'off', deband: config.load().DEBAND, cleanup: config.load().CLEANUP,
  };
  await ensureFullMasters(project, (p) => send('transition:progress', p));
  const full = fullProject(project);
  const key = require('crypto').createHash('sha1').update(JSON.stringify({ v: 1, project, s: { ...s, nvenccPreset: undefined }, mt: full.clips.map((c) => c.info.path + ':' + (c.cache || '')) })).digest('hex').slice(0, 16);
  const dir = path.join(paths.workDir, 'transitions');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `t_${key}.mp4`);
  const url = () => ({ url: `${pathToFileURL(out).href}?k=${key}`, cached: true });
  if (fs.existsSync(out)) return url();
  const hdrOut = path.join(dir, `t_${key}_hdr.mp4`);
  try {
    log.info(`Transition preview: ${full.clips.map((c) => path.basename(c.info.path)).join(' -> ')} (${full.clips[1].transIn ? `${full.clips[1].transIn.type}, ${full.clips[1].transIn.dur} s` : 'no transition'})`);
    await exportProject(paths, full, s, hdrOut, (p) => send('transition:progress', { ...p, stage: p.stage || 'Rendering' }));
    send('transition:progress', { stage: 'Making the preview', overall: 0.99 });
    const ref = full.clips[0].info;
    const hdr = !!(ref.isPQ || ref.isHLG);
    const tmp = out + '.part.mp4';
    await proc.run(paths.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-i', hdrOut, '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', proxy.tonemapChain(ref), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-g', '12', '-bf', '0', '-pix_fmt', 'yuv420p',
      ...(hdr ? proxy.PREVIEW_TAGS : []), '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', tmp]);
    fs.renameSync(tmp, out);
    return { ...url(), cached: false };
  } finally {
    try { fs.unlinkSync(hdrOut); } catch { /* gone */ }
  }
}

// ---------- session ----------
const sessionFile = () => path.join(app.getPath('userData'), 'session.json');
ipcMain.handle('session:save', (_e, state) => {
  fs.writeFileSync(sessionFile(), JSON.stringify(state));
  return true;
});
ipcMain.handle('session:load', () => {
  try { return JSON.parse(fs.readFileSync(sessionFile(), 'utf8')); } catch (_) { return null; }
});

ipcMain.handle('shell:showItem', (_e, p) => { shell.showItemInFolder(p); return true; });
ipcMain.handle('shell:openLogs', () => { shell.openPath(path.dirname(log.path)); return log.path; });

app.whenReady().then(() => {
  loadPaths();
  createWindow();
});
app.on('window-all-closed', () => {
  proc.cancelAll();
  Atomics.store(trackStopFlag, 0, 1);
  if (trackWorker) { trackWorker.postMessage({ type: 'cancelAll' }); setTimeout(() => trackWorker && trackWorker.terminate(), 300); }
  app.quit();
});
