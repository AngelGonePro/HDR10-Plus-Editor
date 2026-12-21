'use strict';
// Dolby Vision: the per-frame Dolby Vision metadata (the "RPU") of a clip is
// read, cut and repeated to match the edit exactly like HDR10+, put into the
// newly encoded video, and checked after export. For clips without Dolby
// Vision it can optionally be generated (from the clip's HDR10+ where it has
// it, otherwise from its static HDR10 values). Uses dovi_tool (quietvoid).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const proc = require('./proc');
const log = require('./log');
const h10 = require('./hdr10plus');

// RPU files from dovi_tool are Annex-B: every frame's RPU NAL starts with 00 00 00 01.
function readNals(file) {
  const d = fs.readFileSync(file);
  const starts = [];
  for (let i = 0; i + 3 < d.length; i++) {
    if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 0 && d[i + 3] === 1) { starts.push(i + 4); i += 3; }
  }
  return starts.map((s, k) => d.subarray(s, k + 1 < starts.length ? starts[k + 1] - 4 : d.length));
}
const START = Buffer.from([0, 0, 0, 1]);
function writeNals(nals, file) {
  fs.writeFileSync(file, Buffer.concat(nals.flatMap((n) => [START, n])));
  return file;
}
function count(file) { return readNals(file).length; }
const fingerprint = (nal) => crypto.createHash('sha1').update(nal).digest('hex').slice(0, 16);

function toolError(r) {
  return (r.b.stderrTail || r.b.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean).pop() || `exit ${r.b.code}`;
}

// Reads a clip's RPU (one per frame, in display order). Profile 7 (two layers)
// is converted to 8.1, which plays on the single layer this app encodes.
// Profile 5 can't be edited here (its picture only looks right after Dolby
// Vision processing), so it returns null. Returns the .rpu path or null.
async function extract(paths, info, outRpu) {
  if (info.dvProfile === 5) {
    log.warn(`${path.basename(info.path)}: Dolby Vision profile 5 can't be edited here (its colours are only correct on a Dolby Vision player)`);
    return null;
  }
  const mode = info.dvProfile === 7 ? ['-m', '2'] : [];
  try {
    const r = await proc.pipe(
      { bin: paths.ffmpeg, args: h10.annexbArgs(info.path) },
      { bin: paths.dovi, args: [...mode, 'extract-rpu', '-', '-o', outRpu] },
      {}, { allowFail: true });
    if (r.b.code !== 0 || !fs.existsSync(outRpu)) {
      log.warn(`No Dolby Vision metadata read from ${path.basename(info.path)}: ${toolError(r)}`);
      return null;
    }
  } catch (e) {
    if (e.cancelled) throw e;
    log.warn(`Dolby Vision read failed for ${path.basename(info.path)}: ${e.message}`);
    return null;
  }
  log.file(`Dolby Vision metadata written: ${outRpu} (${count(outRpu)} frames${mode.length ? ', profile 7 converted to 8.1' : ''})`);
  return outRpu;
}

// The clip's static HDR10 values as Dolby Vision level 6. The mastering peak is rounded
// up to a standard monitor peak (1000 / 4000 / 10000 nits), as the export's HDR10 values.
function level6(info) {
  const md = /L\((\d+),(\d+)\)/.exec(info.masterDisplay || '');
  const [cll, fall] = (info.maxCll || '0,0').split(',').map((v) => Math.max(0, Math.round(Number(v) || 0)));
  const top = md ? Number(md[1]) / 10000 : 1000;
  return {
    max_display_mastering_luminance: [1000, 4000, 10000].find((v) => v >= top) || Math.round(top),
    min_display_mastering_luminance: md ? Math.max(0, Math.round(Number(md[2]))) : 50,
    max_content_light_level: cll,
    max_frame_average_light_level: fall,
  };
}

// Generates Dolby Vision for a clip that has none: profile 8.1 (8.4 for HLG).
// Brightness per scene comes from, in this order:
//  - its HDR10+ (hdr10plusJson, one entry per frame)
//  - its measured brightness (shots: per-scene Level 1 from core/measure.js,
//    with measured = { maxCLL, maxFALL } as the clip-wide level 6 values)
//  - flat: one Level 1 for the whole clip from the measured MaxCLL/MaxFALL
//    (flat = true), or, with nothing measured, its static HDR10 values only.
// Returns one RPU per frame of the clip.
async function generate(paths, info, { hdr10plusJson, length, shots, measured, flat }, outRpu) {
  const l6 = level6(info);
  if (measured && !hdr10plusJson) { l6.max_content_light_level = measured.maxCLL; l6.max_frame_average_light_level = Math.max(1, measured.maxFALL); }
  const cfg = { cm_version: 'V40', profile: info.isHLG ? '8.4' : '8.1', level6: l6 };
  if (!hdr10plusJson && shots) cfg.shots = shots;
  else if (!hdr10plusJson) {
    cfg.length = length;
    if (flat) cfg.default_metadata_blocks = [{ Level1: { min_pq: 1, max_pq: flat.max, avg_pq: flat.avg } }];
  }
  const cfgFile = outRpu.replace(/\.rpu$/, '.generate.json');
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  log.file(`Wrote ${cfgFile}: ${JSON.stringify(cfg)}`);
  const args = ['generate', '-j', cfgFile, '-o', outRpu];
  if (hdr10plusJson) args.push('--hdr10plus-json', hdr10plusJson);
  await proc.run(paths.dovi, args);
  const n = count(outRpu);
  log.info(`${path.basename(info.path)}: Dolby Vision profile ${cfg.profile} generated for ${n} frames ` +
    `(${hdr10plusJson ? 'brightness per scene from its HDR10+' : shots ? `brightness per scene from its measured picture, ${shots.length} scenes` : flat ? 'one brightness for the whole clip, from its measured picture' : 'static, from its HDR10 values'}; L6 ${JSON.stringify(cfg.level6)})`);
  return outRpu;
}

// One RPU per frame for `nFrames` frames: an RPU list that is too long is cut,
// one that is too short repeats its last RPU.
function conform(nals, nFrames, name) {
  if (nals.length === nFrames) return nals;
  log.warn(`${name}: Dolby Vision has ${nals.length} frames, video has ${nFrames}: ${nals.length > nFrames ? 'dropping the extra' : 'repeating the last'}`);
  const out = nals.slice(0, nFrames);
  while (out.length < nFrames) out.push(nals[nals.length - 1]);
  return out;
}

async function inject(paths, hevcIn, rpu, hevcOut) {
  await proc.run(paths.dovi, ['inject-rpu', '-i', hevcIn, '--rpu-in', rpu, '-o', hevcOut, '--no-add-aud']);
  log.file(`Injected Dolby Vision ${rpu} into ${hevcOut}`);
}

// RPU of a finished file (for the check after export).
async function extractPlain(paths, file, outRpu) {
  const r = await proc.pipe(
    { bin: paths.ffmpeg, args: h10.annexbArgs(file) },
    { bin: paths.dovi, args: ['extract-rpu', '-', '-o', outRpu] },
    {}, { allowFail: true });
  return r.b.code === 0 && fs.existsSync(outRpu) ? outRpu : null;
}

module.exports = { extract, generate, inject, extractPlain, readNals, writeNals, count, conform, fingerprint, level6 };
