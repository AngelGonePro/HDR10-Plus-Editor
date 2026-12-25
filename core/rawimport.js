'use strict';
// Importing a MotionCam RAW clip: analyse -> plan the automatic grade -> develop every
// frame (worker threads) into a lossless 10-bit HDR10 master (FFV1 in MKV) with the
// clip's own frame timestamps, its sound, and HDR10 metadata measured on the result.
// The rest of the app then treats the master like any HDR10 phone clip (cutting,
// blur, crop, export, Dolby Vision ...). A changed manual grade makes a new master.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const mcraw = require('./mcraw');
const grade = require('./rawgrade');
const stabm = require('./rawstab');
const proc = require('./proc');
const log = require('./log');
const proxy = require('./proxy');

const STAB_VERSION = 3;
const RAW_VERSION = 11;        // bump when the development changes, so old masters are made again

// ---------------------------------------------------------------- worker pool
class Pool {
  constructor(n) {
    this.workers = []; this.idle = []; this.queue = []; this.jobs = new Map(); this.seq = 0;
    for (let k = 0; k < n; k++) {
      const w = new Worker(path.join(__dirname, 'rawworker.js'));
      w.on('message', (m) => { const j = this.jobs.get(m.id); this.jobs.delete(m.id); this.idle.push(w); this.next(); if (j) (m.error ? j.reject(new Error(m.error)) : j.resolve(m)); });
      w.on('error', (e) => { for (const j of this.jobs.values()) j.reject(e); this.jobs.clear(); });
      this.workers.push(w); this.idle.push(w);
    }
  }
  run(msg) { return new Promise((resolve, reject) => { this.queue.push({ msg, resolve, reject }); this.next(); }); }
  next() {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop(), j = this.queue.shift(), id = ++this.seq;
      this.jobs.set(id, j); w.postMessage({ ...j.msg, id });
    }
  }
  async close() { await Promise.allSettled(this.workers.map((w) => w.terminate())); }
}
function poolSize(W, H, want) {
  const per = W * H * 4 * 5 + W * H * 2 * 2 + 64e6;         // float buffers of one frame + bayer + overhead
  const byMem = Math.max(1, Math.floor((os.freemem() * 0.5) / per));
  // half the CPU threads by default (MCRAW_THREADS sets another number): developing keeps going while the computer stays
  // usable (recording, playback); hyper-threaded cores give little more for this work anyway
  const byCpu = Math.max(1, Math.floor((os.cpus().length || 2) / 2));
  return Math.max(1, Math.min(want || 64, byCpu, byMem, 16));
}

// ---------------------------------------------------------------- helpers
function hash(o) { return crypto.createHash('sha1').update(JSON.stringify(o)).digest('hex').slice(0, 12); }
function fileKey(file) { const st = fs.statSync(file); return { size: st.size, mtime: Math.round(st.mtimeMs) }; }
function stdRate(fps) {
  for (const [n, d] of [[24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [48, 1], [50, 1], [60000, 1001], [60, 1], [120, 1], [240, 1]]) if (Math.abs(n / d - fps) < 0.02 * fps) return [n, d];
  return [Math.max(1, Math.round(fps * 1000)), 1000];
}
function wavBuffer(samples, rate, ch) {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(ch, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * ch * 2, 28); h.writeUInt16LE(ch * 2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

// Opens a raw clip and reads what the plan needs. -> { h, cam, metas, times, timesSec, W, H, fps }
function readClip(file) {
  const h = mcraw.open(file);
  const cam = mcraw.cameraInfo(h);
  if (!h.frames.length) { mcraw.close(h); throw new Error(`${path.basename(file)}: no frames in this raw file`); }
  if (!cam.cfa) { mcraw.close(h); throw new Error(`${path.basename(file)}: sensor layout "${cam.cfaRaw}" is not supported yet (only regular Bayer: rggb, bggr, grbg, gbrg)`); }
  const metas = h.frames.map((_, i) => mcraw.readFrameMeta(h, i));
  const t0 = h.frames[0];
  const timesSec = h.frames.map((t) => (t - t0) / 1e9);
  const durs = timesSec.slice(1).map((t, k) => t - timesSec[k]).filter((d) => d > 0).sort((a, b) => a - b);
  const fps = durs.length ? 1 / durs[durs.length >> 1] : 30;
  return { h, cam, metas, timesSec, W: metas[0].width & ~1, H: metas[0].height & ~1, fps };
}

// The automatic grade plan (cached next to the master).
async function makePlan(clip, file, dir, settings, pool, onProgress) {
  const key = { v: RAW_VERSION, file: fileKey(file), settings };
  const planFile = path.join(dir, 'rawplan.json');
  if (fs.existsSync(planFile)) {
    try { const p = JSON.parse(fs.readFileSync(planFile, 'utf8')); if (JSON.stringify(p.key) === JSON.stringify(key)) { log.info(`${path.basename(file)}: using its saved automatic grade`); return p.plan; } } catch (_) { /* again */ }
  }
  const n = clip.metas.length;
  const every = Math.max(1, Math.round(clip.fps / 4));                // about 4 frames per second
  const idx = []; for (let i = 0; i < n; i += every) idx.push(i);
  if (idx[idx.length - 1] !== n - 1) idx.push(n - 1);
  log.info(`${path.basename(file)}: measuring ${idx.length} of ${n} frames for the automatic grade`);
  let done = 0;
  const samples = await Promise.all(idx.map((i) => pool.run({ cmd: 'analyze', file, i, ap: grade.analysisParams(clip.cam, clip.metas[i]), step: 2 })
    .then((r) => { onProgress(++done / idx.length); return { i, stats: r.stats }; })));
  let plan = grade.buildPlan({ cam: clip.cam, metas: clip.metas, timesSec: clip.timesSec, samples, settings });
  // cuts (a jump of the scene brightness between two samples): find the exact first frame of the new shot by
  // halving the gap, so no frame of the new shot keeps the old shot's exposure
  const cuts = plan.cutSamples.slice(1);
  if (cuts.length) {
    const byI = new Map(samples.map((s) => [s.i, s]));
    const lum = (i) => grade.sampleLogL(clip.cam, clip.metas[i], byI.get(i).stats);
    const get = async (i) => { if (!byI.has(i)) byI.set(i, { i, stats: (await pool.run({ cmd: 'analyze', file, i, ap: grade.analysisParams(clip.cam, clip.metas[i]), step: 2 })).stats }); return byI.get(i); };
    await Promise.all(cuts.map(async (hi0) => {
      let hi = hi0, lo = idx[idx.indexOf(hi0) - 1];
      const a = lum(lo), b = lum(hi);
      while (hi - lo > 1) {
        const m = (lo + hi) >> 1;
        await get(m);
        if (Math.abs(lum(m) - b) < Math.abs(lum(m) - a)) hi = m; else lo = m;
      }
      await get(lo); await get(hi);
    }));
    const all = [...byI.values()].sort((x, y) => x.i - y.i);
    plan = grade.buildPlan({ cam: clip.cam, metas: clip.metas, timesSec: clip.timesSec, samples: all, settings });
    log.info(`${path.basename(file)}: ${plan.shots} shots, cuts at frames ${plan.cutSamples.slice(1).join(', ')}`);
  }
  fs.writeFileSync(planFile, JSON.stringify({ key, plan }));
  return plan;
}

// Stabilization plan from the gyroscope (cached next to the master). -> { ok, noData, reason, outW, outH, tf[], cal }
async function makeStab(clip, file, dir, st, pool, onProgress) {
  const name = path.basename(file);
  if (!mcraw.hasMotion(clip.h, 'gyro')) {
    log.info(`${name}: no gyroscope data in this file (older MotionCam versions don't record it): not stabilized`);
    return { ok: false, noData: true, reason: 'no motion (gyroscope) data in this file' };
  }
  const key = { v: STAB_VERSION, file: fileKey(file), crop: st.crop, smooth: st.smooth };
  const sf = path.join(dir, 'stab.json');
  try { const p = JSON.parse(fs.readFileSync(sf, 'utf8')); if (JSON.stringify(p.key) === JSON.stringify(key)) { log.info(`${name}: using its saved stabilization`); return p.stab; } } catch (_) { /* make it */ }
  const gyro = mcraw.readMotion(clip.h, 'gyro'), ois = mcraw.readMotion(clip.h, 'ois');
  const t0 = clip.h.frames[0];
  log.info(`${name}: stabilizing from ${gyro.length} gyroscope samples (${((gyro[gyro.length - 1].t - gyro[0].t) / 1e9).toFixed(1)} s)` + (ois.length ? ` and ${ois.length} OIS samples` : ''));
  // picture motion between consecutive frames (from small thumbnails of the sensor data)
  // (in order, a few frames ahead, each thumbnail freed once compared: little memory for long clips)
  const n = clip.metas.length;
  const ahead = pool.workers.length * 2, pending = new Map();
  const submit = (i) => pending.set(i, pool.run({ cmd: 'thumb', file, i, cfa: clip.cam.cfa, black: clip.cam.blackLevel[0], white: clip.cam.whiteLevel }));
  for (let i = 0; i < Math.min(n, ahead); i++) submit(i);
  const moves = [];
  let prev = null;
  for (let i = 0; i < n; i++) {
    proc.checkCancel();
    const t = await pending.get(i);
    pending.delete(i);
    if (i + ahead < n) submit(i + ahead);
    if (prev) {
      const m = stabm.motion(prev.data, t.data, t.tw, t.th), sc = clip.W / t.tw;
      moves.push({ i: i - 1, dx: m.dx * sc, dy: m.dy * sc, rot: m.rot, ok: m.ok });
    }
    prev = t;
    if (i % 4 === 0) onProgress({ stage: `Measuring the camera movement (${i + 1}/${n})`, frac: (i + 1) / n });
  }
  const times = clip.h.frames.map((t) => t / 1e9);
  const gyroS = gyro.map((g) => ({ ...g }));
  const cal = stabm.calibrate(moves, times, gyroS, ois, clip.W);
  // the lens's optical stabilization (OIS) was on but its movement isn't in the file: the lens already took out the
  // small shake, so the gyroscope (which sees the hand) no longer shows how the picture moved
  const oisOn = clip.metas.filter((m) => Number(m.oisMode) === 1).length > n / 2 && !ois.length;
  const oisNote = 'the phone\'s optical stabilization (OIS) was on and already steadied the picture';
  let stab;
  if (!cal.ok) stab = { ok: false, reason: oisOn ? `${oisNote}; MotionCam didn't record the lens movement, so the gyroscope can't be matched to the picture (adding gyro stabilization on top would add shake back)` : cal.reason, cal };
  else if (cal.still) stab = { ok: false, still: true, reason: oisOn ? `the camera hardly moved: ${oisNote}` : cal.reason, cal };
  else {
    const p = stabm.plan({ times, gyro: gyroS, ois, cal, W: clip.W, H: clip.H, crop: st.crop, smooth: st.smooth });
    stab = { ok: true, outW: p.outW, outH: p.outH, tf: p.tf, cal, info: p.info };
  }
  const c = stab.cal || {};
  log.info(`${name}: stabilization ${stab.ok ? `on: ${stab.outW}x${stab.outH} (${Math.round(st.crop * 100)}% of ${clip.W}x${clip.H}), ` +
    `gyro matched to the picture (fit ${c.r2.toFixed(2)}, focal length ${Math.round(c.f)} px, time offset ${(c.tau * 1000).toFixed(1)} ms, axes ${c.perm.join('/')} signs ${c.signs.join('/')}${c.ois ? `, OIS x${c.ois.k.toFixed(2)}` : ''}), ` +
    `${stab.info.limitedFrames} frame(s) where the crop limited the correction` : `off: ${stab.reason}`}` + (Number.isFinite(c.rms) ? `; picture moved ${c.rms.toFixed(1)} px per frame on average` : ''));
  fs.writeFileSync(sf, JSON.stringify({ key, stab }));
  return stab;
}

// Develops the clip into an HDR10 master. manual: the Grade panel's values; stabilize: from the gyroscope.
// cell: 1 = full size; 2 / 4 = reduced (each 2x2 / 4x4 sensor cell one pixel, see rawdev's fp.cell): the import's master,
// for the preview and the Grade panel - 3x / 9x less work than full size. The full-size master is made when an export
// needs it (ensureFull in clips.js).
// -> { master, plan, maxCLL, maxFALL, stab: { ok, reason, ... }, ... }
async function develop(paths, file, dir, { manual = null, settings = {}, stabilize = false, stabSettings = {}, onProgress = () => {}, cell = 1 } = {}) {
  const half = cell > 1;
  fs.mkdirSync(dir, { recursive: true });
  const name = path.basename(file);
  const clip = readClip(file);
  const pool = new Pool(poolSize(clip.W, clip.H, settings.workers));
  log.info(`${name}: MotionCam RAW ${clip.metas[0].width}x${clip.metas[0].height}, ${clip.metas.length} frames, ${clip.fps.toFixed(2)} fps, ` +
    `sensor ${clip.cam.cfa}, black ${clip.cam.blackLevel.join('/')}, white ${clip.cam.whiteLevel}, ${clip.cam.model || 'unknown phone'}; ${pool.workers.length} worker threads`);
  log.info(`${name}: camera metadata keys: ${Object.keys(clip.h.metadata).join(', ')}; frame metadata keys: ${Object.keys(clip.metas[0]).join(', ')}`);
  try {
    const plan = await makePlan(clip, file, dir, settings, pool, (f) => onProgress({ stage: 'Measuring the raw clip', frac: f }));
    log.info(`${name}: automatic grade: ${plan.shots} shot(s), mid-grey ${plan.summary.mid} nits, ISO ${plan.iso}` +
      (plan.haveExposureMetadata ? `, scene ${plan.summary.sceneKeyCdm2} cd/m2` : ' (no exposure metadata: brightness from the picture only)') +
      `, sharpen ${plan.noise.sharpen.toFixed(2)}, chroma noise ${plan.noise.chromaDenoise.toFixed(2)}` +
      (plan.summary.brightLimitStops < 0 ? `, bright areas held back ${(-plan.summary.brightLimitStops).toFixed(1)} stops (never brighter than in reality)` : '') +
      (plan.summary.flashes ? `, ${plan.summary.flashes} flash(es) kept bright without changing the exposure` : ''));
    const man = { ...grade.MANUAL_ZERO, ...(manual || {}) };
    const st = { crop: Number(stabSettings.crop) > 0.5 && Number(stabSettings.crop) < 1 ? Number(stabSettings.crop) : 0.9, smooth: Number(stabSettings.smooth) > 0 ? Number(stabSettings.smooth) : 0.5 };
    const stab = stabilize ? await makeStab(clip, file, dir, st, pool, onProgress) : null;
    // (a Dehaze of 0 leaves the key as it was before the slider existed: no re-development)
    const manKey = { ...man }; if (!(Number(manKey.dehaze) > 0)) delete manKey.dehaze;
    const { workers: _w, ...look } = settings;   // (the number of threads doesn't change the picture)
    const master = path.join(dir, `${half ? `half${cell}` : 'master'}_${hash({ v: RAW_VERSION, f: fileKey(file), settings: look, man: manKey, stab: stab && stab.ok ? { st, s: STAB_VERSION } : null })}.mkv`);
    const infoFile = master.replace(/\.mkv$/, '.json');
    const stabOut = stab ? { ok: stab.ok, noData: !!stab.noData, still: !!stab.still, reason: stab.reason || null, outW: stab.outW || null, outH: stab.outH || null,
      fit: stab.cal && Number.isFinite(stab.cal.r2) ? Math.round(stab.cal.r2 * 100) / 100 : null } : null;
    if (fs.existsSync(master) && fs.existsSync(infoFile)) {
      log.info(`${name}: using the developed master ${master}`);
      return { ...JSON.parse(fs.readFileSync(infoFile, 'utf8')), master, plan, stab: stabOut };
    }
    // remove masters of other grades (they are large); a new half-size master (a new grade) also makes the full-size one stale
    const own = path.basename(master).replace(/\.mkv$/, '');
    const stale = half ? /^(master|half)_.*\.(mkv|json)$/ : /^master_.*\.(mkv|json)$/;
    for (const f of fs.readdirSync(dir)) {
      if (/^tmp_master/.test(f) || (!f.startsWith(own + '.') && stale.test(f))) fs.rmSync(path.join(dir, f), { force: true });
    }
    const r = await render(paths, file, dir, clip, plan, man, pool, master, onProgress, stab && stab.ok ? stab : null, cell);
    fs.writeFileSync(infoFile, JSON.stringify(r));
    return { ...r, master, plan, stab: stabOut };
  } finally {
    await pool.close();
    mcraw.close(clip.h);
  }
}

async function render(paths, file, dir, clip, plan, man, pool, master, onProgress, stab = null, cell = 1) {
  const half = cell > 1;
  const name = path.basename(file);
  const n = clip.metas.length, FW = stab ? stab.outW : clip.W, FH = stab ? stab.outH : clip.H;
  // (the sizes the worker makes: developFrame's reduced size, or the stabilized crop at that scale)
  const W = !half ? FW : stab ? Math.round(stab.outW / cell / 2) * 2 : Math.floor(clip.W / (2 * cell)) * 2;
  const H = !half ? FH : stab ? Math.round(stab.outH / cell / 2) * 2 : Math.floor(clip.H / (2 * cell)) * 2;
  const [fn, fd] = stdRate(clip.fps);
  const tmp = path.join(dir, 'tmp_master.mkv');
  // (half the CPU for the lossless encoder: the frames are developed at the same time, and the computer stays usable)
  const threads = Math.max(2, Math.floor((os.cpus().length || 2) / 2));
  // The frames are tagged as what they are (BT.2020 PQ, limited range) on the INPUT side too: a y4m pipe carries no
  // colour matrix, and ffmpeg 8 then converts "unknown" (treated as BT.601) to the output's BT.2020 matrix - a hue
  // shift on every developed frame (scrambled eggs went from golden to lime yellow; the Grade panel's still, which
  // ffmpeg reads with the right tags, stayed golden). ffmpeg 6 and 7 didn't convert, so this only showed with ffmpeg 8.
  const args = ['-hide_banner', '-nostats', '-y', '-f', 'yuv4mpegpipe',
    '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', '-color_range', 'tv', '-i', '-', '-c:v', 'ffv1', '-level', '3', '-g', '1', '-slices', '24', '-slicecrc', '0',
    '-threads', String(threads), '-pix_fmt', 'yuv420p10le', '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', '-color_range', 'tv', tmp];
  const { child, done } = proc.start(paths.ffmpeg, args, { stdin: 'pipe' });
  let failed = null;
  done.catch((e) => { failed = e; });
  child.stdin.on('error', (e) => { failed = failed || e; });
  const write = (b) => new Promise((resolve, reject) => {
    if (failed) { reject(failed); return; }
    if (child.stdin.write(b)) resolve(); else child.stdin.once('drain', resolve);
  });
  await write(Buffer.from(`YUV4MPEG2 W${W} H${H} F${fn}:${fd} Ip A1:1 C420p10 XYSCSS=420P10\n`));
  let cll = 0, fall = 0;
  const t0 = Date.now();
  const inflight = new Map();
  const ahead = pool.workers.length * 2;
  const submit = (i) => inflight.set(i, pool.run({ cmd: 'develop', file, i, bin: cell, fp: grade.frameParams(plan, clip.cam, clip.metas[i], i, man),
    stab: stab ? { ...stab.tf[i], ow: stab.outW, oh: stab.outH } : null }));
  for (let i = 0; i < Math.min(n, ahead); i++) submit(i);
  try {
    for (let i = 0; i < n; i++) {
      if (failed) throw failed;
      proc.checkCancel();
      const r = await inflight.get(i);
      inflight.delete(i);
      if (i + ahead < n) submit(i + ahead);
      if (r.cll > cll) cll = r.cll;
      if (r.fall > fall) fall = r.fall;
      await write(Buffer.from('FRAME\n'));
      await write(Buffer.from(r.Y.buffer, r.Y.byteOffset, r.Y.byteLength));
      await write(Buffer.from(r.U.buffer, r.U.byteOffset, r.U.byteLength));
      await write(Buffer.from(r.V.buffer, r.V.byteOffset, r.V.byteLength));
      if (i % 4 === 0) onProgress({ stage: `Developing the raw clip (${i + 1}/${n})`, frac: (i + 1) / n });
    }
    child.stdin.end();
    await done;
  } catch (e) {
    try { child.kill('SIGKILL'); } catch (_) { /* gone */ }
    await Promise.allSettled([...inflight.values()]);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  const secs = (Date.now() - t0) / 1000;
  log.info(`${name}: developed ${n} frames${half ? ` at 1/${cell} size (${W}x${H}, for the preview)` : ''} in ${secs.toFixed(1)} s (${(n / secs).toFixed(1)} frames/s); MaxCLL ${Math.round(cll)}, MaxFALL ${Math.round(fall)} nits`);
  // sound, placed where it was recorded relative to the first frame
  onProgress({ stage: 'Adding the sound and the timing', frac: 1 });
  const au = mcraw.readAudio(clip.h);
  let wav = null, audioOffsetMs = 0;
  if (au.chunks.length && au.sampleRate > 0 && au.channels > 0) {
    const total = au.chunks.reduce((s, c) => s + c.samples.length, 0);
    const all = new Int16Array(total);
    let o = 0; for (const c of au.chunks) { all.set(c.samples, o); o += c.samples.length; }
    wav = path.join(dir, 'tmp_audio.wav');
    fs.writeFileSync(wav, wavBuffer(all, au.sampleRate, au.channels));
    if (au.chunks[0].timestamp > 0) audioOffsetMs = (au.chunks[0].timestamp - clip.h.frames[0]) / 1e6;
    log.info(`${name}: sound ${au.sampleRate} Hz, ${au.channels} channel(s), ${(total / au.channels / au.sampleRate).toFixed(2)} s, starts ${audioOffsetMs.toFixed(1)} ms ${audioOffsetMs >= 0 ? 'after' : 'before'} the first frame`);
  } else log.info(`${name}: no sound in this raw file`);
  const ts = path.join(dir, 'tmp_timestamps.txt');
  fs.writeFileSync(ts, '# timestamp format v2\n' + clip.timesSec.map((t) => (t * 1000).toFixed(6)).join('\n') + '\n');
  const maxCLL = Math.max(1, Math.round(cll)), maxFALL = Math.max(1, Math.round(fall));
  // the mastering monitor's peak: a standard one (1000 / 4000 / 10000 nits) that holds the grade's peak;
  // a phone player tone-maps a 300-nit mastering display wrongly
  const peak = plan.settings.peak;
  const mk = ['-o', master,
    '--timestamps', `0:${ts}`, '--colour-matrix', '0:9', '--colour-range', '0:1', '--colour-transfer-characteristics', '0:16', '--colour-primaries', '0:9',
    '--max-content-light', `0:${maxCLL}`, '--max-frame-light', `0:${maxFALL}`, '--max-luminance', `0:${[1000, 4000, 10000].find((v) => v >= peak) || peak}`, '--min-luminance', '0:0.0001',
    '--chromaticity-coordinates', '0:0.680,0.320,0.265,0.690,0.150,0.060', '--white-colour-coordinates', '0:0.3127,0.3290',
    tmp];
  if (wav) mk.push('--sync', `0:${Math.round(audioOffsetMs)}`, wav);
  await proc.run(paths.mkvmerge, mk, { allowFail: true }).then((r) => { if (r.code > 1) throw new Error(`mkvmerge failed:\n${r.stderrTail}`); });
  for (const f of [tmp, wav, ts]) if (f) fs.rmSync(f, { force: true });
  return { maxCLL, maxFALL, frames: n, width: FW, height: FH, devW: W, devH: H, cell, sensorW: clip.W, sensorH: clip.H, fps: clip.fps, audioOffsetMs, secs, raw: { version: RAW_VERSION, iso: plan.iso, shots: plan.shots, mid: plan.summary.mid } };
}

// One developed frame (the Grade panel's live picture), as yuv420p10le buffers.
async function developStill(file, dir, i, manual, settings = {}) {
  const clip = readClip(file);
  const pool = new Pool(Math.min(4, poolSize(clip.W, clip.H)));
  try {
    const plan = await makePlan(clip, file, dir, settings, pool, () => {});
    const r = await pool.run({ cmd: 'develop', file, i: Math.max(0, Math.min(clip.metas.length - 1, i)), fp: grade.frameParams(plan, clip.cam, clip.metas[i], i, manual) });
    return { ...r, fps: clip.fps };
  } finally { await pool.close(); mcraw.close(clip.h); }
}

// The Grade panel's preview: one frame with the given grade, developed like the clip's preview (reduced size), tone-mapped to SDR like the preview video
// (same filter chain), written as a PNG. -> { png, ms }
async function stillPng(paths, file, dir, i, manual, settings, outPng, { w = 0, h = 0, stabilize = false, stabSettings = {}, cell = 2 } = {}) {
  const t0 = Date.now();
  const clip = readClip(file);
  const pool = new Pool(1);
  let r;
  try {
    const plan = await makePlan(clip, file, dir, settings, pool, () => {});
    const k = Math.max(0, Math.min(clip.metas.length - 1, Math.round(i) || 0));
    const man = { ...grade.MANUAL_ZERO, ...(manual || {}) };
    // stabilized clips: the still has the same framing as the stabilized preview
    let sb = null;
    if (stabilize) {
      const st = { crop: Number(stabSettings.crop) > 0.5 && Number(stabSettings.crop) < 1 ? Number(stabSettings.crop) : 0.9, smooth: Number(stabSettings.smooth) > 0 ? Number(stabSettings.smooth) : 0.5 };
      const s2 = await makeStab(clip, file, dir, st, pool, () => {});
      if (s2.ok) sb = { ...s2.tf[k], ow: s2.outW, oh: s2.outH };
    }
    // developed exactly like the clip's preview (the same reduced development as its master, the same scaling and
    // tone mapping): the picture while trying a grade is the picture after Apply
    r = await pool.run({ cmd: 'develop', file, i: k, bin: cell, fp: grade.frameParams(plan, clip.cam, clip.metas[k], k, man), stab: sb });
  } finally { await pool.close(); mcraw.close(clip.h); }
  // the frame is tagged as HDR10 (a y4m file carries no colour tags), then the preview's own tone mapping
  const vf = ['setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv'];
  if (w && h) vf.push(`scale=${w}:${h}:flags=bilinear`);
  vf.push('zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0:peak=10,zscale=t=bt709:m=bt709:r=pc,format=rgb24');
  const y4m = Buffer.concat([Buffer.from(`YUV4MPEG2 W${r.W} H${r.H} F30:1 Ip A1:1 C420p10 XYSCSS=420P10\nFRAME\n`),
    Buffer.from(r.Y.buffer, r.Y.byteOffset, r.Y.byteLength), Buffer.from(r.U.buffer, r.U.byteOffset, r.U.byteLength), Buffer.from(r.V.buffer, r.V.byteOffset, r.V.byteLength)]);
  const tmpY = outPng.replace(/\.png$/i, '') + '.y4m';
  fs.writeFileSync(tmpY, y4m);
  try {
    await proc.run(paths.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-f', 'yuv4mpegpipe', '-i', tmpY, '-vf', vf.join(','), '-frames:v', '1', outPng]);
    // the same frame as a one-frame video made exactly like the preview video (same tone mapping, encoding and tags):
    // the window shows it the way it shows the developed clip, so the picture while trying a grade is the picture
    // after Apply (Windows in HDR mode shows a still image with another brightness curve than a video)
    const vf2 = ['setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc:range=tv'];
    if (w && h) vf2.push(`scale=${w}:${h}:flags=bilinear`);
    vf2.push(proxy.tonemapChain({ isPQ: true }));
    await proc.run(paths.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-f', 'yuv4mpegpipe', '-i', tmpY, '-vf', vf2.join(','), '-frames:v', '1',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p', ...proxy.PREVIEW_TAGS, '-movflags', '+faststart', outPng.replace(/\.png$/i, '.mp4')]);
  } finally { fs.rmSync(tmpY, { force: true }); }
  const ms = Date.now() - t0;
  log.info(`${path.basename(file)}: grade preview of frame ${i} written: ${outPng} (${ms} ms)`);
  return { png: outPng, mp4: outPng.replace(/\.png$/i, '.mp4'), ms };
}

// Which motion sensors the file recorded: { gyro, ois, accel } (sample chunk counts)
function motionInfo(file) {
  let h = null;
  try { h = mcraw.open(file); return { gyro: h.motion.gyro.length, ois: h.motion.ois.length, accel: h.motion.accel.length }; } catch (_) { return { gyro: 0, ois: 0, accel: 0 }; } finally { if (h) mcraw.close(h); }
}

// The reduced development for a preview of this long edge: 4x4 cells while that still gives at least the preview's size
// (a 4K clip -> 1020 px for a 960 px preview), else 2x2
function previewCell(file, longEdge) {
  let h = null;
  try { h = mcraw.open(file); const m = h.frames && h.frames.length ? readFrameMetaSafe(h) : null; const W = m ? Math.max(m.width, m.height) : 0; return W && W / 4 >= longEdge ? 4 : 2; } catch (_) { return 2; } finally { if (h) mcraw.close(h); }
}
function readFrameMetaSafe(h) { try { return mcraw.readFrameMeta(h, 0); } catch (_) { return null; } }

const isRaw = (f) => /\.mcraw$/i.test(f || '');
module.exports = { develop, developStill, stillPng, readClip, isRaw, motionInfo, previewCell, RAW_VERSION, Pool };
