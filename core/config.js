'use strict';
// Loads and saves every configurable value from the .env file next to
// package.json. Nothing else in the app hardcodes a path.
const fs = require('fs');
const path = require('path');
const os = require('os');

const APP_ROOT = path.resolve(__dirname, '..');
const ENV_PATH = process.env.HDRCE_ENV_PATH || path.join(APP_ROOT, '.env');

const IS_WIN = process.platform === 'win32';

// dovi_tool's Windows release unzips to a folder like
// Documents\dovi_tool-2.3.3-x86_64-pc-windows-msvc. Use the newest such folder
// that holds dovi_tool.exe; without one, the bare name (found on PATH).
const DOVI_BARE = IS_WIN ? 'dovi_tool.exe' : 'dovi_tool';
function findDoviTool() {
  if (!IS_WIN) return DOVI_BARE;
  try {
    const docs = path.join(os.homedir(), 'Documents');
    const found = fs.readdirSync(docs, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^dovi_tool/i.test(d.name) && fs.existsSync(path.join(docs, d.name, 'dovi_tool.exe')))
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (found.length) return path.join(docs, found[0], 'dovi_tool.exe');
  } catch (_) { /* no Documents folder */ }
  return DOVI_BARE;
}

// Defaults used only when a key is missing from .env.
const DEFAULTS = {
  FFMPEG_PATH: IS_WIN ? 'ffmpeg.exe' : 'ffmpeg',
  FFPROBE_PATH: '', // empty = ffprobe next to FFMPEG_PATH
  NVENCC_PATH: IS_WIN ? 'NVEncC64.exe' : 'nvencc',
  HDR10PLUS_TOOL_PATH: IS_WIN ? 'hdr10plus_tool.exe' : 'hdr10plus_tool',
  MKVMERGE_PATH: IS_WIN ? 'C:\\Program Files\\MKVToolNix\\mkvmerge.exe' : 'mkvmerge',
  DOVI_TOOL_PATH: findDoviTool(),
  HWACCEL: IS_WIN ? 'cuda' : 'none', // ffmpeg -hwaccel value for decoding: cuda | d3d11va | auto | none
  ENCODER: 'nvencc', // nvencc (GPU) | x265 (CPU)
  NVENCC_PRESET: 'quality', // NVEncC -u: performance | default | quality | P1..P7
  EXPORT_10BIT: 'on', // on = always encode 10-bit (Main10), also from 8-bit sources | off = 8-bit sources stay 8-bit
  CLEANUP: 'auto', // auto = remove compression blocks of 8-bit sources, keeping faint detail | on | off
  DEBAND: 'off', // off = the source as it is | auto (mild for 8-bit sources) | mild | strong: smooth compression blocks (also removes faint fine lines)
  WORK_DIR: '', // empty = <system temp>/hdr-clip-editor
  OUTPUT_DIR: '', // empty = folder of the first clip
  PROXY_WIDTH: '960', // preview + tracking resolution (long edge for portrait)
  BLUR_STRENGTH: '24', // downscale factor used for the blur (higher = blurrier)
  BLUR_STYLE: 'blur', // blur | pixelate
  BOX_PADDING: '12', // % added around every plate box
  OUTPUT_CONTAINER: 'mp4', // mp4 | mkv
  OUTPUT_HEIGHT: '0', // 0 = biggest clip's size, 2160 / 1440 / 1080 = that 16:9 frame (3840x2160...), -1 = custom size below
  OUTPUT_CUSTOM_W: '5120', // custom output width (OUTPUT_HEIGHT=-1), e.g. 5120x2160 or 3440x1440 for ultrawide
  OUTPUT_CUSTOM_H: '2160', // custom output height
  TRIM_BARS: 'off', // on = cut the output frame's height to the tallest clip (no black bars at the top and bottom in at least one clip)
  BITRATE_MODE: 'source', // source = match each clip's bitrate | fixed
  BITRATE_KBPS: '40000', // used when BITRATE_MODE=fixed
  AUDIO_BITRATE_KBPS: '0', // 0 = match source audio bitrate
  SLOW_SPEED: '0.125', // speed for new slow-motion parts (0.5, 0.25, 0.125, 0.0625)
  SLOW_AUDIO: 'stretch', // stretch = slowed, pitch kept | tape = slowed and deeper | mute = silent
  FPS_MODE: 'keep', // keep = every clip keeps its own frame rate | lowest = whole video at the lowest clip's rate
  DV_GENERATE: 'off', // on = add Dolby Vision for HDR clips that have none | off
  HDR10PLUS_KEEP: 'on', // off = write the video without HDR10+ (also clips that have it)
  HDR10PLUS_GENERATE: 'off', // on = add HDR10+ (measured scene by scene) to PQ clips that have none
  DV_MEASURE_STEP: '1', // add Dolby Vision: measure every Nth frame of clips without HDR10+
  FLASH_THRESHOLD: '15', // lightning finder: brightness jump needed (preview levels 0-255)
  FLASH_BEFORE_SEC: '0.3', // slow motion starts this long before each flash
  FLASH_AFTER_SEC: '0.7', // ...and ends this long after it
  MCRAW_PEAK_NITS: '300', // MotionCam RAW import: brightest highlights (nits); 300 like the SDR->HDR converter (looks the same on every HDR TV)
  MCRAW_BRIGHT_NITS: '0', // MotionCam RAW import: the brightest 5% of a frame is never shown brighter than in reality or than this (0 = 30% of the peak)
  MCRAW_MID_NITS: '36', // MotionCam RAW import: brightness (nits) the automatic grade gives a normal scene's average
  MCRAW_SHADOW_CONTRAST: '1.14', // MotionCam RAW import: contrast below mid-grey (1 = as measured; 1.14 = deeper shadows, no washed-out look)
  MCRAW_BRIGHTNESS_EV: '-0.2', // MotionCam RAW import: overall brightness of the automatic grade, in stops
  MCRAW_VIBRANCE: '0.12', // MotionCam RAW import: automatic vibrance (pale colours a little richer, skin left alone); 0 = off
  MCRAW_EXPORT_BPP: '0.3', // MotionCam RAW: export bitrate when matching the source (bits per pixel; 0.3 = about 75 Mbit/s at 4K 30 fps)
  MCRAW_STAB_CROP: '0.9', // MotionCam RAW stabilization: part of the width/height kept (0.9 = 90%; less = steadier for strong shake, smaller picture)
  MCRAW_STAB_SMOOTH: '0.5', // MotionCam RAW stabilization: smoothing time in seconds (more = steadier, follows turns more slowly)
  MCRAW_THREADS: '0', // MotionCam RAW: frames developed at once (0 = half the CPU threads, so the computer stays usable)
  LOW_PRIORITY: 'on', // on = the app's heavy work (developing, encoding) runs below normal priority: recording (OBS), games and other programs come first
};

const ORDER = Object.keys(DEFAULTS);

const COMMENTS = {
  FFMPEG_PATH: 'Full path to ffmpeg (8.x recommended; gyan.dev full build works)',
  FFPROBE_PATH: 'Full path to ffprobe. Leave empty to use the ffprobe in the same folder as ffmpeg',
  NVENCC_PATH: 'Full path to NVEncC64.exe (rigaya NVEnc) - GPU HEVC encoder',
  HDR10PLUS_TOOL_PATH: 'Full path to hdr10plus_tool (quietvoid) - reads/writes HDR10+ metadata',
  MKVMERGE_PATH: 'Full path to mkvmerge (MKVToolNix) - keeps the exact phone timestamps',
  DOVI_TOOL_PATH: 'Full path to dovi_tool (quietvoid) - reads/writes Dolby Vision metadata (only needed for Dolby Vision). Empty or plain dovi_tool.exe = the newest Documents\\dovi_tool-*\\dovi_tool.exe, else dovi_tool.exe on PATH',
  HWACCEL: 'ffmpeg hardware decoding: cuda | d3d11va | auto | none',
  ENCODER: 'Encoder: nvencc (GPU, fast) | x265 (CPU, slow fallback)',
  NVENCC_PRESET: 'NVEncC preset: performance | default | quality | P1..P7',
  CLEANUP: 'Remove the compression blocks of 8-bit sources (Blu-ray, web video) without losing faint drawn lines (only blocks the codec left perfectly flat are smoothed): auto (8-bit clips) | on (all clips) | off',
  DEBAND: 'Smooth the compression blocks of 8-bit sources (dark, smooth areas) before scaling: off (default, keeps every faint line) | auto (mild for 8-bit clips) | mild | strong. It also removes faint drawn lines as weak as the blocks',
  EXPORT_10BIT: 'Encode 10-bit (Main10) also from 8-bit (SDR) sources: on | off (on avoids banding and blocking in dark gradients; off = 8-bit for very old players)',
  WORK_DIR: 'Folder for previews and temporary files. Empty = system temp folder',
  OUTPUT_DIR: 'Default export folder. Empty = same folder as the first clip',
  PROXY_WIDTH: 'Preview/tracking size in pixels (long edge)',
  BLUR_STRENGTH: 'Blur strength (bigger = blurrier). 24 makes plates unreadable at 4K',
  BLUR_STYLE: 'blur | pixelate',
  BOX_PADDING: 'Extra % added around each plate box so edges are covered',
  OUTPUT_CONTAINER: 'mp4 | mkv',
  OUTPUT_HEIGHT: '0 = size of the biggest clip. 2160 / 1440 / 1080 = that 16:9 frame (3840x2160 / 2560x1440 / 1920x1080; upright when the video is). -1 = OUTPUT_CUSTOM_W x OUTPUT_CUSTOM_H',
  OUTPUT_CUSTOM_W: 'Custom output width in pixels (used when OUTPUT_HEIGHT=-1)',
  OUTPUT_CUSTOM_H: 'Custom output height in pixels (used when OUTPUT_HEIGHT=-1)',
  BITRATE_MODE: 'source = match each clip\'s video bitrate | fixed = use BITRATE_KBPS',
  BITRATE_KBPS: 'Video bitrate in kbps when BITRATE_MODE=fixed',
  AUDIO_BITRATE_KBPS: 'AAC bitrate in kbps. 0 = match the source audio bitrate',
  SLOW_SPEED: 'Speed for new slow-motion parts: 0.5 (1/2), 0.25 (1/4), 0.125 (1/8), 0.0625 (1/16)',
  SLOW_AUDIO: 'Audio in slow-motion parts: stretch (slowed, pitch kept) | tape (slowed and deeper) | mute (silent)',
  FPS_MODE: 'Frame rate of the export: keep (each clip its own, exact) | lowest (the whole video at the lowest clip frame rate, e.g. 30)',
  DV_GENERATE: 'Add Dolby Vision to HDR clips that have none: on | off (clips that have Dolby Vision always keep it)',
  HDR10PLUS_KEEP: 'Write HDR10+ into the video: on | off (off removes it, also from clips that have it)',
  HDR10PLUS_GENERATE: 'Add HDR10+ to HDR10 (PQ) clips that have none, measured scene by scene from the exported picture: on | off',
  DV_MEASURE_STEP: 'Add Dolby Vision, clips without HDR10+: measure the brightness of every Nth frame (1 = every frame, most accurate; 5 = every 5th frame like the SDR->HDR converter, about 3x faster). Measured once per clip and saved with its preview',
  FLASH_THRESHOLD: 'Lightning finder: how big a sudden brightness jump counts (lower = finds fainter flashes)',
  FLASH_BEFORE_SEC: 'Lightning finder: seconds of slow motion before each flash',
  FLASH_AFTER_SEC: 'Lightning finder: seconds of slow motion after each flash',
};

function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

// Updates don't ship a .env (it would overwrite your settings); on the very
// first start it is made from .env.example.
const EXAMPLE_PATH = path.join(APP_ROOT, '.env.example');
function ensureEnv() {
  if (!process.env.HDRCE_ENV_PATH && !fs.existsSync(ENV_PATH) && fs.existsSync(EXAMPLE_PATH)) {
    try { fs.copyFileSync(EXAMPLE_PATH, ENV_PATH); } catch (_) { /* defaults are used */ }
  }
}

// Old defaults replaced: MCRAW_EXPORT_BPP 0.12 (about 30 Mbit/s at 4K 30 fps: too little for RAW detail; flat areas blocked);
// DEBAND auto (it also removed faint drawn lines)
const OLD_DEFAULTS = { MCRAW_EXPORT_BPP: ['0.12'], DEBAND: ['auto'] };

function load() {
  ensureEnv();
  let fileVals = {};
  if (fs.existsSync(ENV_PATH)) fileVals = parseEnv(fs.readFileSync(ENV_PATH, 'utf8'));
  // a setting still at an old default takes the new one (a value set by hand stays)
  for (const [k, olds] of Object.entries(OLD_DEFAULTS)) if (olds.includes(fileVals[k])) fileVals[k] = DEFAULTS[k];
  const cfg = { ...DEFAULTS, ...fileVals };
  // empty or the bare name: use the dovi_tool found in Documents, if there is one
  if (!cfg.DOVI_TOOL_PATH || cfg.DOVI_TOOL_PATH === DOVI_BARE) cfg.DOVI_TOOL_PATH = findDoviTool();
  return cfg;
}

function save(values) {
  const merged = { ...load(), ...values };
  const lines = ['# HDR10+ Clip Editor settings. Edited by the Settings panel or by hand.', ''];
  for (const k of ORDER) {
    if (COMMENTS[k]) lines.push(`# ${COMMENTS[k]}`);
    const v = String(merged[k] ?? '');
    lines.push(`${k}="${v}"`);
    lines.push('');
  }
  fs.writeFileSync(ENV_PATH, lines.join('\n'), 'utf8');
  return merged;
}

// Resolved tool paths and folders (derived values).
function resolved(cfg = load()) {
  let ffprobe = cfg.FFPROBE_PATH;
  if (!ffprobe) {
    const dir = path.dirname(cfg.FFMPEG_PATH);
    const name = IS_WIN ? 'ffprobe.exe' : 'ffprobe';
    ffprobe = dir && dir !== '.' ? path.join(dir, name) : name;
  }
  const work = cfg.WORK_DIR || path.join(os.tmpdir(), 'hdr-clip-editor');
  fs.mkdirSync(work, { recursive: true });
  return {
    ffmpeg: cfg.FFMPEG_PATH,
    ffprobe,
    nvencc: cfg.NVENCC_PATH,
    hdr10plus: cfg.HDR10PLUS_TOOL_PATH,
    mkvmerge: cfg.MKVMERGE_PATH,
    dovi: cfg.DOVI_TOOL_PATH,
    hwaccel: cfg.HWACCEL,
    workDir: work,
    cfg,
  };
}

module.exports = { load, save, resolved, DEFAULTS, ENV_PATH, APP_ROOT };
