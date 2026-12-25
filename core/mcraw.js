'use strict';
// Reader for MotionCam Pro RAW video (.mcraw), ported from MotionCam's own open
// decoder (github.com/mirsadm/motioncam-decoder, Apache-2.0): Decoder.cpp,
// RawData.cpp (compression type 7) and RawData_Legacy.cpp (type 6).
// Container: "MOTION " + version 3, a JSON camera-metadata item, then per frame
// a BUFFER item (compressed Bayer data) followed by a METADATA item (frame JSON),
// audio chunks, an audio index, and at the very end the frame index.
// Everything is little-endian. Files can be several GB, so nothing is read whole.
const fs = require('fs');

const T = { BUFFER_INDEX: 0, BUFFER_INDEX_DATA: 1, BUFFER: 2, METADATA: 3, AUDIO_INDEX: 4, AUDIO_DATA: 5, AUDIO_DATA_METADATA: 6,
  AUDIO_DATA_F32: 7, GYRO_INDEX: 8, GYRO_DATA: 9, OIS_INDEX: 10, OIS_DATA: 11, ACCELEROMETER_INDEX: 12, ACCELEROMETER_DATA: 13 };
const INDEX_MAGIC = 0x8A905612 | 0;
const CONTAINER_VERSION = 3;
const COMPRESSION = 7, COMPRESSION_LEGACY = 6;

class McrawError extends Error {}

function readAt(fd, pos, len) {
  const b = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, b, got, len - got, pos + got);
    if (n <= 0) throw new McrawError(`Unexpected end of file at ${pos + got}`);
    got += n;
  }
  return b;
}
const i64 = (b, o) => Number(b.readBigInt64LE(o));

// Opens a file: metadata, sorted frame list (timestamps in ns), frame offsets, audio offsets.
function open(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const h = readAt(fd, 0, 8);
    if (h.toString('latin1', 0, 7) !== 'MOTION ') throw new McrawError('Not a MotionCam RAW file (wrong header)');
    if (h[7] !== CONTAINER_VERSION) throw new McrawError(`Unsupported MotionCam container version ${h[7]} (this app reads version ${CONTAINER_VERSION})`);
    const mi = readAt(fd, 8, 8);
    if (mi.readUInt32LE(0) !== T.METADATA) throw new McrawError('Invalid camera metadata');
    const msize = mi.readUInt32LE(4);
    const metadata = JSON.parse(readAt(fd, 16, msize).toString('utf8'));
    const bufferStart = 16 + msize;
    // frame index at the end
    const tail = readAt(fd, size - 24, 24);
    if (tail.readUInt32LE(0) !== T.BUFFER_INDEX) throw new McrawError('Invalid file: no frame index at the end (the recording may not have been finished)');
    if (tail.readInt32LE(8) !== INDEX_MAGIC) throw new McrawError('Corrupted file (bad index magic number)');
    const n = tail.readInt32LE(12), idxOff = i64(tail, 16);
    const ib = readAt(fd, idxOff, n * 16);
    const offsets = [];
    for (let k = 0; k < n; k++) offsets.push({ offset: i64(ib, k * 16), timestamp: i64(ib, k * 16 + 8) });
    offsets.sort((a, b) => a.timestamp - b.timestamp);
    // extra items after the last frame: audio index, motion-sensor indexes (gyro, OIS, accelerometer)
    let audio = [];
    const motion = { gyro: [], ois: [], accel: [] };
    const motionIndex = (key) => {
      const mh = readAt(fd, pos, 8);
      const nm = mh.readUInt32LE(4);
      if (mh.readUInt32LE(0) !== 1 || 8 + nm * 16 > size - pos) throw new McrawError(`Invalid ${key} index`);
      const mb = readAt(fd, pos + 8, nm * 16);
      for (let k = 0; k < nm; k++) motion[key].push({ offset: i64(mb, k * 16), timestamp: i64(mb, k * 16 + 8) });
    };
    let pos = offsets.length ? Math.max(...offsets.map((o) => o.offset)) : bufferStart;
    const skip = new Set([T.BUFFER, T.METADATA, T.AUDIO_DATA, T.AUDIO_DATA_METADATA, T.AUDIO_DATA_F32, T.GYRO_DATA,
      T.ACCELEROMETER_DATA, T.OIS_DATA]);
    while (pos + 8 <= size) {
      const it = readAt(fd, pos, 8);
      const type = it.readUInt32LE(0), isz = it.readUInt32LE(4);
      pos += 8;
      if (type === T.AUDIO_INDEX) {
        const ai = readAt(fd, pos, 16);
        const na = i64(ai, 0);
        const ab = readAt(fd, pos + 16, na * 16);
        for (let k = 0; k < na; k++) audio.push({ offset: i64(ab, k * 16), timestamp: i64(ab, k * 16 + 8) });
        pos += 16 + na * 16;
      } else if (type === T.GYRO_INDEX) { motionIndex('gyro'); pos += isz; }
      else if (type === T.OIS_INDEX) { motionIndex('ois'); pos += isz; }
      else if (type === T.ACCELEROMETER_INDEX) { motionIndex('accel'); pos += isz; }
      else if (skip.has(type)) pos += isz;
      else break;
    }
    return { file, fd, size, metadata, frames: offsets.map((o) => o.timestamp), offsets, audio, motion };
  } catch (e) { fs.closeSync(fd); throw e; }
}
function close(h) { try { fs.closeSync(h.fd); } catch (_) { /* closed */ } }

// Reads frame i: { meta, data (compressed) } without decoding.
function readFrameRaw(h, i) {
  const o = h.offsets[i];
  if (!o) throw new McrawError(`Frame ${i} not found`);
  const it = readAt(h.fd, o.offset, 8);
  if (it.readUInt32LE(0) !== T.BUFFER) throw new McrawError(`Frame ${i}: invalid buffer type`);
  const dsize = it.readUInt32LE(4);
  const data = readAt(h.fd, o.offset + 8, dsize);
  const mi = readAt(h.fd, o.offset + 8 + dsize, 8);
  if (mi.readUInt32LE(0) !== T.METADATA) throw new McrawError(`Frame ${i}: invalid metadata`);
  const meta = JSON.parse(readAt(h.fd, o.offset + 16 + dsize, mi.readUInt32LE(4)).toString('utf8'));
  return { meta, data, timestamp: o.timestamp };
}
function readFrameMeta(h, i) {
  const o = h.offsets[i];
  const it = readAt(h.fd, o.offset, 8);
  const dsize = it.readUInt32LE(4);
  const mi = readAt(h.fd, o.offset + 8 + dsize, 8);
  return JSON.parse(readAt(h.fd, o.offset + 16 + dsize, mi.readUInt32LE(4)).toString('utf8'));
}

// Decodes a compressed frame to a width*height Uint16Array of Bayer values.
function decodeFrame(meta, data, out) {
  const w = meta.width, hgt = meta.height;
  out = out && out.length === w * hgt ? out : new Uint16Array(w * hgt);
  const ct = meta.compressionType;
  let n;
  if (ct === COMPRESSION) n = decode7(out, w, hgt, data);
  else if (ct === COMPRESSION_LEGACY) n = decodeLegacy(out, w, hgt, data);
  else throw new McrawError(`Unsupported compression type ${ct}`);
  if (n <= 0) throw new McrawError('Failed to decompress frame');
  return out;
}
function readFrame(h, i, out) {
  const r = readFrameRaw(h, i);
  return { meta: r.meta, timestamp: r.timestamp, bayer: decodeFrame(r.meta, r.data, out) };
}

// Audio: interleaved int16 chunks with their timestamps (ns, -1 if none).
function readAudio(h) {
  const chunks = [];
  for (const o of h.audio) {
    const it = readAt(h.fd, o.offset, 8);
    if (it.readUInt32LE(0) !== T.AUDIO_DATA) continue;   // (32-bit float audio is not read by MotionCam's decoder either)
    const sz = it.readUInt32LE(4);
    const raw = readAt(h.fd, o.offset + 8, sz);
    const s = new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + (sz & ~1)));
    let ts = -1;
    if (o.offset + 16 + sz <= h.size) {
      const mi = readAt(h.fd, o.offset + 8 + sz, 8);
      if (mi.readUInt32LE(0) === T.AUDIO_DATA_METADATA) ts = i64(readAt(h.fd, o.offset + 16 + sz, 8), 0);
    }
    chunks.push({ timestamp: ts, samples: s });
  }
  const ex = h.metadata.extraData || {};
  return { sampleRate: ex.audioSampleRate || 0, channels: ex.audioChannels || 0, chunks };
}

// Motion sensor samples (newer MotionCam files), on the frames' nanosecond timeline:
//   'gyro'  -> [{ t, x, y, z }] rad/s, device axes;  'accel' -> [{ t, x, y, z }] m/s^2 incl. gravity
//   'ois'   -> [{ t, x, y }] lens (OIS) shift in pixels
// Empty when the file has none. Samples are sorted by time.
function readMotion(h, kind) {
  const want = { gyro: T.GYRO_DATA, accel: T.ACCELEROMETER_DATA, ois: T.OIS_DATA }[kind];
  const per = kind === 'ois' ? 16 : 24;
  const out = [];
  for (const o of (h.motion && h.motion[kind]) || []) {
    const it = readAt(h.fd, o.offset, 16);
    if (it.readUInt32LE(0) !== want) continue;
    const sz = it.readUInt32LE(4), ver = it.readUInt32LE(8), n = it.readUInt32LE(12);
    if (ver !== 1 || 8 + n * per !== sz) continue;
    const b = readAt(h.fd, o.offset + 16, n * per);
    for (let k = 0; k < n; k++) {
      const p = k * per;
      out.push(kind === 'ois' ? { t: i64(b, p), x: b.readFloatLE(p + 8), y: b.readFloatLE(p + 12) }
        : { t: i64(b, p), x: b.readFloatLE(p + 8), y: b.readFloatLE(p + 12), z: b.readFloatLE(p + 16) });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}
function hasMotion(h, kind = 'gyro') { return !!(h.motion && h.motion[kind] && h.motion[kind].length); }

// ---------------- compression type 7 (RawData.cpp) ----------------
const BLK = 64;
const LEN7 = [0, 8, 16, 24, 32, 40, 48, 64, 64, 80, 80, 128, 128, 128, 128, 128, 128];
// One 64-value block. Values are spread over 8 "lanes" (bytes); out[8k + j] comes from byte j of each 8-byte group.
function block7(o, bits, d, off, len) {
  const L = LEN7[Math.min(bits, 16)];
  if (off + L > len) return len - off;                       // (as the original: block left untouched)
  switch (bits) {
    case 0: o.fill(0); break;
    case 1: for (let j = 0; j < 8; j++) { const p = d[off + j]; for (let k = 0; k < 8; k++) o[8 * k + j] = (p >> k) & 1; } break;
    case 2: for (let hf = 0; hf < 2; hf++) for (let j = 0; j < 8; j++) { const p = d[off + 8 * hf + j]; for (let k = 0; k < 4; k++) o[32 * hf + 8 * k + j] = (p >> (2 * k)) & 3; } break;
    case 3: for (let j = 0; j < 8; j++) {
      const p0 = d[off + j], p1 = d[off + 8 + j], p2 = d[off + 16 + j];
      o[j] = p0 & 7; o[8 + j] = (p0 >> 3) & 7; o[16 + j] = ((p0 >> 6) & 3) | (((p2 >> 6) & 1) << 2);
      o[24 + j] = p1 & 7; o[32 + j] = (p1 >> 3) & 7; o[40 + j] = ((p1 >> 6) & 3) | (((p2 >> 7) & 1) << 2);
      o[48 + j] = p2 & 7; o[56 + j] = (p2 >> 3) & 7;
    } break;
    case 4: for (let q = 0; q < 4; q++) for (let j = 0; j < 8; j++) { const p = d[off + 8 * q + j]; o[16 * q + j] = p & 15; o[16 * q + 8 + j] = p >> 4; } break;
    case 5: for (let j = 0; j < 8; j++) {
      const p0 = d[off + j], p1 = d[off + 8 + j], p2 = d[off + 16 + j], p3 = d[off + 24 + j], p4 = d[off + 32 + j];
      o[j] = p0 & 31; o[8 + j] = p1 & 31; o[16 + j] = p2 & 31; o[24 + j] = p3 & 31; o[32 + j] = p4 & 31;
      o[40 + j] = ((p0 >> 5) & 7) | (((p3 >> 5) & 3) << 3);
      o[48 + j] = ((p1 >> 5) & 7) | (((p4 >> 5) & 3) << 3);
      o[56 + j] = ((p2 >> 5) & 7) | (((p3 >> 7) & 1) << 3) | (((p4 >> 7) & 1) << 4);
    } break;
    case 6: for (let j = 0; j < 8; j++) {
      const p = [0, 1, 2, 3, 4, 5].map((k) => d[off + 8 * k + j]);
      for (let k = 0; k < 6; k++) o[8 * k + j] = p[k] & 63;
      o[48 + j] = ((p[0] >> 6) & 3) | (((p[1] >> 6) & 3) << 2) | (((p[2] >> 6) & 3) << 4);
      o[56 + j] = ((p[3] >> 6) & 3) | (((p[4] >> 6) & 3) << 2) | (((p[5] >> 6) & 3) << 4);
    } break;
    case 7: case 8: for (let i = 0; i < 64; i++) o[i] = d[off + i]; break;
    case 9: case 10: for (let j = 0; j < 8; j++) {
      const p4 = d[off + 32 + j], p9 = d[off + 72 + j];
      o[j] = d[off + j] | ((p4 & 3) << 8); o[8 + j] = d[off + 8 + j] | (((p4 >> 2) & 3) << 8);
      o[16 + j] = d[off + 16 + j] | (((p4 >> 4) & 3) << 8); o[24 + j] = d[off + 24 + j] | (((p4 >> 6) & 3) << 8);
      o[32 + j] = d[off + 40 + j] | ((p9 & 3) << 8); o[40 + j] = d[off + 48 + j] | (((p9 >> 2) & 3) << 8);
      o[48 + j] = d[off + 56 + j] | (((p9 >> 4) & 3) << 8); o[56 + j] = d[off + 64 + j] | (((p9 >> 6) & 3) << 8);
    } break;
    default: for (let i = 0; i < 64; i++) o[i] = d[off + 2 * i] | (d[off + 2 * i + 1] << 8); break;   // 11..16 bits: raw 16-bit
  }
  return L;
}
function metadata7(d, off, len) {
  const n = d[off] | (d[off + 1] << 8) | (d[off + 2] << 16) | (d[off + 3] << 24);
  off += 4;
  const out = new Uint16Array(Math.ceil(n / BLK) * BLK);
  const blk = new Uint16Array(BLK);
  for (let i = 0; i < n; i += BLK) {
    const bits = (d[off] >> 4) & 15, ref = ((d[off] & 15) << 8) | d[off + 1];
    off += 2;
    off += block7(blk, bits, d, off, len);
    for (let x = 0; x < BLK; x++) out[i + x] = (blk[x] + ref) & 0xffff;
  }
  return out;
}
function decode7(out, width, height, d) {
  const len = d.length;
  const u32 = (o) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;
  const ew = u32(0), eh = u32(4), bitsOff = u32(8), refsOff = u32(12);
  if (bitsOff > len || refsOff > len || ew % BLK || ew < width) return 0;
  const bits = metadata7(d, bitsOff, len), refs = metadata7(d, refsOff, len);
  let off = 16;
  const p0 = new Uint16Array(BLK), p1 = new Uint16Array(BLK), p2 = new Uint16Array(BLK), p3 = new Uint16Array(BLK);
  const rows = [new Uint16Array(ew), new Uint16Array(ew), new Uint16Array(ew), new Uint16Array(ew)];
  let mi = 0, o = 0;
  const H2 = BLK / 2;
  for (let y = 0; y < eh; y += 4) {
    for (let x = 0; x < ew; x += BLK) {
      const r0 = refs[mi], r1 = refs[mi + 1], r2 = refs[mi + 2], r3 = refs[mi + 3];
      off += block7(p0, bits[mi], d, off, len);
      off += block7(p1, bits[mi + 1], d, off, len);
      off += block7(p2, bits[mi + 2], d, off, len);
      off += block7(p3, bits[mi + 3], d, off, len);
      const a = rows[0], b = rows[1], c = rows[2], e = rows[3];
      for (let i = 0; i < BLK; i += 2) {
        const k = i >> 1;
        a[x + i] = p0[k] + r0; a[x + i + 1] = p1[k] + r1;
        b[x + i] = p2[k] + r2; b[x + i + 1] = p3[k] + r3;
        c[x + i] = p0[H2 + k] + r0; c[x + i + 1] = p1[H2 + k] + r1;
        e[x + i] = p2[H2 + k] + r2; e[x + i + 1] = p3[H2 + k] + r3;
      }
      mi += 4;
    }
    for (let r = 0; r < 4; r++) {
      if (y + r >= height) break;                               // (the original writes past the end here; never happens in real files)
      out.set(rows[r].subarray(0, width), o); o += width;
    }
  }
  return o;
}

// ---------------- compression type 6, legacy (RawData_Legacy.cpp) ----------------
// Two 16-value blocks per 32 pixels, each with its own 2-byte header (4 bits: bit
// depth, 12 bits: reference). Values are packed MSB first; 11..16 bits = big-endian 16-bit.
const LEN6 = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 32, 32, 32, 32, 32, 32];
function block6(o, st, d, off, len) {
  if (off + 2 >= len) return len - off;
  let bits = Math.min(16, (d[off] >> 4) & 15);
  st.ref = ((d[off] & 15) << 8) | d[off + 1];
  const L = LEN6[bits];
  if (off + 2 + L >= len) return len - off;
  const s = off + 2;
  if (bits === 0) o.fill(0, 0, 16);
  else if (bits >= 11) for (let i = 0; i < 16; i++) o[i] = (d[s + 2 * i] << 8) | d[s + 2 * i + 1];
  else {
    let acc = 0, nb = 0, p = s;
    const mask = (1 << bits) - 1;
    for (let i = 0; i < 16; i++) {
      while (nb < bits) { acc = (acc << 8) | d[p++]; nb += 8; }
      nb -= bits; o[i] = (acc >> nb) & mask; acc &= (1 << nb) - 1;
    }
  }
  return 2 + L;
}
function decodeLegacy(out, width, height, d) {
  const len = d.length;
  const pw = 32 * Math.ceil(width / 32);
  const row = new Uint16Array(pw), p = new Uint16Array(32), pa = p.subarray(0, 16), pb = p.subarray(16);
  const s0 = { ref: 0 }, s1 = { ref: 0 };
  let off = 0, o = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < pw; x += 32) {
      off += block6(pa, s0, d, off, len);
      off += block6(pb, s1, d, off, len);
      for (let i = 0; i < 32; i += 2) { row[x + i] = p[i >> 1] + s0.ref; row[x + i + 1] = p[16 + (i >> 1)] + s1.ref; }
    }
    out.set(row.subarray(0, width), o); o += width;
  }
  return o;
}

// DNG LightSource code for an illuminant given as a number or as a name ("standarda", "d65", "Tungsten", ...)
const ILLUM_NAMES = { daylight: 1, fluorescent: 2, tungsten: 3, incandescent: 3, flash: 4, fineweather: 9, cloudyweather: 10, cloudy: 10, shade: 11,
  daylightfluorescent: 12, daywhitefluorescent: 13, coolwhitefluorescent: 14, whitefluorescent: 15, warmwhitefluorescent: 16,
  standarda: 17, stda: 17, a: 17, standardb: 18, stdb: 18, b: 18, standardc: 19, stdc: 19, c: 19, d55: 20, d65: 21, d75: 22, d50: 23, isostudiotungsten: 24 };
function illuminantCode(v, dflt) {
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n;
  if (typeof v === 'string') { const k = v.toLowerCase().replace(/[^a-z0-9]/g, ''); if (ILLUM_NAMES[k]) return ILLUM_NAMES[k]; }
  return dflt;
}

// Camera description used for developing (container metadata, with the defaults MotionCam's example uses).
function cameraInfo(h) {
  const m = h.metadata;
  const arr = (k, n) => (Array.isArray(m[k]) && m[k].length >= n && m[k].every((v) => Number.isFinite(Number(v))) ? m[k].map(Number) : null);
  const cfa = String(m.sensorArrangment || m.sensorArrangement || 'rggb').toLowerCase();
  return {
    cfa: ['rggb', 'bggr', 'grbg', 'gbrg'].includes(cfa) ? cfa : null,
    cfaRaw: cfa,
    blackLevel: (arr('blackLevel', 1) || [0]).concat([0, 0, 0]).slice(0, Math.max(1, (arr('blackLevel', 1) || [0]).length)),
    whiteLevel: Number(m.whiteLevel) || 1023,
    colorMatrix1: arr('colorMatrix1', 9), colorMatrix2: arr('colorMatrix2', 9),
    forwardMatrix1: arr('forwardMatrix1', 9), forwardMatrix2: arr('forwardMatrix2', 9),
    // MotionCam writes the calibration illuminants as names (colorIlluminant1: "standarda", colorIlluminant2: "d65");
    // DNG files use numbers (calibrationIlluminant1/2). Without them, the usual phone order: 1 = Standard A, 2 = D65.
    illuminant1: illuminantCode(m.colorIlluminant1 ?? m.calibrationIlluminant1, 17), illuminant2: illuminantCode(m.colorIlluminant2 ?? m.calibrationIlluminant2, 21),
    baselineExposure: Number(m.baselineExposure) || 0,
    orientation: Number(m.sensorOrientation) || 0,
    model: (m.extraData && m.extraData.metadata && m.extraData.metadata['build.model']) || m.uniqueCameraModel || '',
  };
}

module.exports = { open, close, readFrameRaw, readFrameMeta, readFrame, decodeFrame, readAudio, readMotion, hasMotion, cameraInfo, McrawError, T, INDEX_MAGIC };
