// @ts-check
// Ported from urza/yap wwwroot/js/media-meta.js.
// Pure-JS binary metadata preservation for client-side photo and video compression:
// - Extracts raw TIFF EXIF bytes from JPEG, WebP, PNG, and HEIC/AVIF files.
// - Patches Orientation (to 1 after canvas auto-orientation) and pixel dimensions in place,
//   keeping every camera, lens, capture-date, GPS, and Makernote tag intact.
// - Safely trims large trailing IFD1 embedded thumbnails when no tag points past them.
// - Injects EXIF back into JPEG (APP1) and WebP (VP8X + EXIF chunk).
// - Detects animated WebP and APNG so compression never flattens animations.
// - Streams MP4/MOV moov metadata (udta, meta) and splices it into compressed MP4s while
//   adjusting stco/co64 chunk offsets.

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
const MAX_JPEG_APP1_TIFF = 65535 - 8;                     // 2-byte length + 6-byte "Exif\0\0"
const MAX_MP4_MOOV_READ = 16 * 1024 * 1024;
const MAX_MP4_META_COPY = 512 * 1024;

// Type byte sizes for TIFF IFD entries (types 1..13) used for trailing thumbnail trim checks.
const TIFF_TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

function readU32BE(u8, off) {
  return ((u8[off] << 24) | (u8[off + 1] << 16) | (u8[off + 2] << 8) | u8[off + 3]) >>> 0;
}

function writeU32BE(u8, off, val) {
  u8[off] = (val >>> 24) & 0xff;
  u8[off + 1] = (val >>> 16) & 0xff;
  u8[off + 2] = (val >>> 8) & 0xff;
  u8[off + 3] = val & 0xff;
}

function fourcc(u8, off) {
  return String.fromCharCode(u8[off], u8[off + 1], u8[off + 2], u8[off + 3]);
}

function isTiffHeader(u8, off = 0) {
  if (off + 8 > u8.length) return false;
  return (u8[off] === 0x49 && u8[off + 1] === 0x49 && u8[off + 2] === 0x2a && u8[off + 3] === 0x00)
      || (u8[off] === 0x4d && u8[off + 1] === 0x4d && u8[off + 2] === 0x00 && u8[off + 3] === 0x2a);
}

function normalizeTiff(u8) {
  if (!u8 || u8.length < 8) return null;
  if (u8.length >= 14 && EXIF_HEADER.every((b, i) => u8[i] === b)) u8 = u8.subarray(6);
  return isTiffHeader(u8) ? new Uint8Array(u8) : null;
}

// ---- Animation checks (prevent flattening animated WebP or APNG on canvas) ----

export async function isAnimatedImage(file, format) {
  if (format === 'gif') return true;
  try {
    if (format === 'webp') {
      const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
      if (head.length >= 21 && fourcc(head, 0) === 'RIFF' && fourcc(head, 8) === 'WEBP' && fourcc(head, 12) === 'VP8X') {
        return (head[20] & 0x02) !== 0; // ANIM flag in VP8X
      }
      return false;
    }
    if (format === 'png') {
      // APNG places an acTL chunk before the first IDAT chunk.
      let off = 8;
      const limit = Math.min(file.size, 2 * 1024 * 1024);
      while (off + 8 <= limit) {
        const hdr = new Uint8Array(await file.slice(off, off + 8).arrayBuffer());
        if (hdr.length < 8) break;
        const len = readU32BE(hdr, 0);
        const type = fourcc(hdr, 4);
        if (type === 'acTL') return true;
        if (type === 'IDAT' || type === 'IEND') return false;
        off += 12 + len;
      }
      return false;
    }
  } catch { /* fall through */ }
  return false;
}

// Reads PNG IHDR color type (byte 25) to avoid a full canvas alpha scan on opaque RGB/grayscale PNGs.
export async function pngMayHaveAlpha(file) {
  try {
    const head = new Uint8Array(await file.slice(0, 32).arrayBuffer());
    if (head.length >= 26 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
      const colorType = head[25];
      // 0 = grayscale, 2 = RGB (no alpha channel; rare tRNS chunk checked below only if needed)
      if (colorType === 4 || colorType === 6 || colorType === 3) return true;
      // Check for tRNS chunk before IDAT on grayscale/RGB PNGs.
      let off = 8;
      while (off + 8 <= Math.min(file.size, 256 * 1024)) {
        const hdr = new Uint8Array(await file.slice(off, off + 8).arrayBuffer());
        if (hdr.length < 8) break;
        const len = readU32BE(hdr, 0);
        const type = fourcc(hdr, 4);
        if (type === 'tRNS') return true;
        if (type === 'IDAT' || type === 'IEND') return false;
        off += 12 + len;
      }
      return false;
    }
  } catch { /* conservative fallback */ }
  return true;
}

// ---- EXIF extraction (JPEG, WebP, PNG, HEIC/AVIF) ----

function scanJpegExif(u8) {
  if (u8.length < 4 || u8[0] !== 0xff || u8[1] !== 0xd8) return { tiff: null, done: true };
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let off = 2;
  while (off + 4 <= u8.length) {
    if (u8[off] !== 0xff) { off++; continue; }
    const marker = u8[off + 1];
    if (marker === 0xff) { off++; continue; }
    if (marker === 0xd9 || marker === 0xda) return { tiff: null, done: true };
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; }
    const segLen = dv.getUint16(off + 2);
    if (segLen < 2) return { tiff: null, done: true };
    if (off + 2 + segLen > u8.length) return { tiff: null, done: false };
    if (marker === 0xe1 && segLen >= 16) {
      const payload = u8.subarray(off + 4, off + 2 + segLen);
      if (EXIF_HEADER.every((b, i) => payload[i] === b)) {
        const tiff = normalizeTiff(payload);
        if (tiff) return { tiff, done: true };
      }
    }
    off += 2 + segLen;
  }
  return { tiff: null, done: false };
}

async function extractJpegExif(file) {
  const first = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
  const r1 = scanJpegExif(first);
  if (r1.tiff || r1.done || file.size <= 65536) return r1.tiff;
  // Some phones place large ICC or XMP segments before APP1 EXIF; widen up to 512 KB.
  const wider = new Uint8Array(await file.slice(0, 524_288).arrayBuffer());
  return scanJpegExif(wider).tiff;
}

async function extractWebpExif(file) {
  let off = 12;
  while (off + 8 <= file.size) {
    const hdr = new Uint8Array(await file.slice(off, off + 8).arrayBuffer());
    if (hdr.length < 8) break;
    const type = fourcc(hdr, 0);
    const size = new DataView(hdr.buffer).getUint32(4, true);
    if (type === 'EXIF' && size >= 8 && size <= 1024 * 1024 && off + 8 + size <= file.size) {
      const payload = new Uint8Array(await file.slice(off + 8, off + 8 + size).arrayBuffer());
      return normalizeTiff(payload);
    }
    off += 8 + size + (size & 1);
  }
  return null;
}

async function extractPngExif(file) {
  let off = 8;
  while (off + 8 <= file.size) {
    const hdr = new Uint8Array(await file.slice(off, off + 8).arrayBuffer());
    if (hdr.length < 8) break;
    const len = readU32BE(hdr, 0);
    const type = fourcc(hdr, 4);
    if (type === 'eXIf' && len >= 8 && len <= 1024 * 1024 && off + 8 + len <= file.size) {
      const payload = new Uint8Array(await file.slice(off + 8, off + 8 + len).arrayBuffer());
      return normalizeTiff(payload);
    }
    if (type === 'IEND') break;
    off += 12 + len;
  }
  return null;
}

function readUintBE(u8, off, size) {
  let v = 0;
  for (let i = 0; i < size; i++) v = v * 256 + u8[off + i];
  return v;
}

function iterBoxes(u8, start, end) {
  const boxes = [];
  let off = start;
  while (off + 8 <= end) {
    let size = readU32BE(u8, off);
    const type = fourcc(u8, off + 4);
    let headerLen = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = readU32BE(u8, off + 8) * 4294967296 + readU32BE(u8, off + 12);
      headerLen = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < headerLen || off + size > end) break;
    boxes.push({ type, start: off, headerLen, end: off + size, size });
    off += size;
  }
  return boxes;
}

async function findTopBox(file, targetType) {
  let off = 0;
  while (off + 8 <= file.size) {
    const hdr = new Uint8Array(await file.slice(off, off + 16).arrayBuffer());
    if (hdr.length < 8) break;
    let size = readU32BE(hdr, 0);
    const type = fourcc(hdr, 4);
    let headerLen = 8;
    if (size === 1) {
      if (hdr.length < 16) break;
      size = readU32BE(hdr, 8) * 4294967296 + readU32BE(hdr, 12);
      headerLen = 16;
    } else if (size === 0) {
      size = file.size - off;
    }
    if (size < headerLen || off + size > file.size) break;
    if (type === targetType) return { type, start: off, headerLen, end: off + size, size };
    off += size;
  }
  return null;
}

async function extractHeicExif(file) {
  const metaBox = await findTopBox(file, 'meta');
  if (!metaBox || metaBox.size > 512 * 1024) return null;
  const meta = new Uint8Array(await file.slice(metaBox.start, metaBox.end).arrayBuffer());
  const contentStart = metaBox.headerLen + 4; // meta is a FullBox (4-byte version + flags)
  if (contentStart >= meta.length) return null;
  const children = iterBoxes(meta, contentStart, meta.length);

  // Locate item ID for type "Exif" inside iinf -> infe boxes.
  const iinf = children.find(b => b.type === 'iinf');
  if (!iinf) return null;
  const iinfVer = meta[iinf.start + iinf.headerLen];
  const infeStart = iinf.start + iinf.headerLen + 4 + (iinfVer === 0 ? 2 : 4);
  let exifItemId = null;
  for (const infe of iterBoxes(meta, infeStart, iinf.end)) {
    if (infe.type !== 'infe') continue;
    const p = infe.start + infe.headerLen;
    if (p + 12 > infe.end) continue;
    const ver = meta[p];
    if (ver === 2 && p + 12 <= infe.end) {
      const id = (meta[p + 4] << 8) | meta[p + 5];
      if (fourcc(meta, p + 8) === 'Exif') { exifItemId = id; break; }
    } else if (ver === 3 && p + 14 <= infe.end) {
      const id = readU32BE(meta, p + 4);
      if (fourcc(meta, p + 10) === 'Exif') { exifItemId = id; break; }
    }
  }
  if (exifItemId === null) return null;

  // Locate byte offset and length of the Exif item inside iloc.
  const iloc = children.find(b => b.type === 'iloc');
  if (!iloc) return null;
  let p = iloc.start + iloc.headerLen;
  if (p + 8 > iloc.end) return null;
  const ver = meta[p];
  p += 4;
  const offSize = meta[p] >> 4, lenSize = meta[p] & 0x0f; p++;
  const baseOffSize = meta[p] >> 4, idxSize = (ver === 1 || ver === 2) ? (meta[p] & 0x0f) : 0; p++;
  const itemCount = ver < 2 ? ((meta[p] << 8) | meta[p + 1]) : readU32BE(meta, p);
  p += ver < 2 ? 2 : 4;

  for (let i = 0; i < itemCount && p < iloc.end; i++) {
    const id = ver < 2 ? ((meta[p] << 8) | meta[p + 1]) : readU32BE(meta, p);
    p += ver < 2 ? 2 : 4;
    let method = 0;
    if (ver === 1 || ver === 2) { method = meta[p + 1] & 0x0f; p += 2; }
    p += 2; // data_reference_index
    const baseOff = baseOffSize ? readUintBE(meta, p, baseOffSize) : 0;
    p += baseOffSize;
    const extCount = (meta[p] << 8) | meta[p + 1];
    p += 2;
    for (let j = 0; j < extCount && p < iloc.end; j++) {
      p += idxSize;
      const extOff = offSize ? readUintBE(meta, p, offSize) : 0; p += offSize;
      const extLen = lenSize ? readUintBE(meta, p, lenSize) : 0; p += lenSize;
      if (id === exifItemId && method === 0 && extLen >= 12 && extLen <= 1024 * 1024) {
        const start = baseOff + extOff;
        if (start + extLen > file.size) return null;
        const raw = new Uint8Array(await file.slice(start, start + extLen).arrayBuffer());
        // ISO/IEC 23008-12 prefixes the Exif item with a 4-byte offset to the TIFF header.
        const tiffSkip = readU32BE(raw, 0);
        if (4 + tiffSkip + 8 <= raw.length) {
          return normalizeTiff(raw.subarray(4 + tiffSkip));
        }
        return normalizeTiff(raw);
      }
    }
  }
  return null;
}

export async function extractImageExif(file, format) {
  try {
    if (format === 'jpeg') return await extractJpegExif(file);
    if (format === 'webp') return await extractWebpExif(file);
    if (format === 'png') return await extractPngExif(file);
    if (format === 'bmff-image') return await extractHeicExif(file);
  } catch { /* malformed metadata never blocks uploads */ }
  return null;
}

// ---- EXIF inspection and in-place patching ----

export function readExifOrientation(tiff) {
  if (!isTiffHeader(tiff)) return 1;
  const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const le = tiff[0] === 0x49;
  const ifd0 = dv.getUint32(4, le);
  if (ifd0 < 8 || ifd0 + 2 > tiff.length) return 1;
  const count = dv.getUint16(ifd0, le);
  for (let i = 0; i < count; i++) {
    const e = ifd0 + 2 + i * 12;
    if (e + 12 > tiff.length) break;
    if (dv.getUint16(e, le) === 0x0112 && dv.getUint16(e + 2, le) === 3 && dv.getUint32(e + 4, le) === 1) {
      const val = dv.getUint16(e + 8, le);
      return val >= 1 && val <= 8 ? val : 1;
    }
  }
  return 1;
}

// Tracks the highest byte referenced by an IFD so we can verify whether an IFD1 thumbnail sits
// strictly at the end of the TIFF buffer with no tags or Makernotes past it.
function maxEndOfIfd(dv, len, base, le) {
  if (base < 8 || base + 2 > len) return len;
  const count = dv.getUint16(base, le);
  let maxEnd = base + 2 + count * 12 + 4;
  if (maxEnd > len) return len;
  for (let i = 0; i < count; i++) {
    const e = base + 2 + i * 12;
    const type = dv.getUint16(e + 2, le);
    const num = dv.getUint32(e + 4, le);
    const unit = TIFF_TYPE_SIZE[type] ?? 0;
    if (!unit) return len; // unknown type: do not trim
    const byteLen = unit * num;
    if (byteLen > 4) {
      const off = dv.getUint32(e + 8, le);
      if (off + byteLen > maxEnd) maxEnd = off + byteLen;
    }
  }
  return maxEnd;
}

// Updates Orientation and dimension tags in place after canvas redraw, keeping all other tags
// (camera, lens, DateTimeOriginal, GPS IFD, Makernotes) bit-for-bit untouched.
export function patchExifForCanvas(tiff, newW, newH, { resetOrientation = true } = {}) {
  if (!isTiffHeader(tiff)) return null;
  const out = new Uint8Array(tiff);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const le = out[0] === 0x49;
  const ifd0 = dv.getUint32(4, le);
  if (ifd0 < 8 || ifd0 + 2 > out.length) return out;

  const patchIfd = (base, updates) => {
    if (base < 8 || base + 2 > out.length) return {};
    const count = dv.getUint16(base, le);
    const ptrs = {};
    for (let i = 0; i < count; i++) {
      const e = base + 2 + i * 12;
      if (e + 12 > out.length) break;
      const tag = dv.getUint16(e, le);
      const type = dv.getUint16(e + 2, le);
      const num = dv.getUint32(e + 4, le);
      if ((tag === 0x8769 || tag === 0x8825) && (type === 4 || type === 13) && num === 1) {
        ptrs[tag] = dv.getUint32(e + 8, le);
      }
      if (tag in updates && num === 1) {
        const val = updates[tag];
        if (type === 3 && val <= 0xffff) {
          dv.setUint16(e + 8, val, le);
          dv.setUint16(e + 10, 0, le);
        } else if (type === 4) {
          dv.setUint32(e + 8, val, le);
        }
      }
    }
    return ptrs;
  };

  const ifd0Updates = { 0x0100: newW, 0x0101: newH };
  if (resetOrientation) ifd0Updates[0x0112] = 1;
  const ptrs = patchIfd(ifd0, ifd0Updates);
  const exifPtr = ptrs[0x8769] ?? null;
  const gpsPtr = ptrs[0x8825] ?? null;
  if (exifPtr) patchIfd(exifPtr, { 0xa002: newW, 0xa003: newH });

  // Trim a large trailing IFD1 embedded JPEG thumbnail (often 15-40 KB on phones) when it lies
  // strictly past every tag in IFD0, ExifIFD, and GPSIFD.
  const count0 = dv.getUint16(ifd0, le);
  const nextOffPos = ifd0 + 2 + count0 * 12;
  if (nextOffPos + 4 <= out.length) {
    const ifd1 = dv.getUint32(nextOffPos, le);
    if (ifd1 >= 8 && ifd1 + 2 <= out.length) {
      const count1 = dv.getUint16(ifd1, le);
      let thumbOff = 0, thumbLen = 0;
      for (let i = 0; i < count1; i++) {
        const e = ifd1 + 2 + i * 12;
        if (e + 12 > out.length) break;
        const tag = dv.getUint16(e, le);
        const type = dv.getUint16(e + 2, le);
        if (tag === 0x0201 && (type === 4 || type === 3)) thumbOff = type === 4 ? dv.getUint32(e + 8, le) : dv.getUint16(e + 8, le);
        if (tag === 0x0202 && (type === 4 || type === 3)) thumbLen = type === 4 ? dv.getUint32(e + 8, le) : dv.getUint16(e + 8, le);
      }
      if (thumbLen > 4096 && thumbOff > 8 && thumbOff + thumbLen <= out.length && thumbOff + thumbLen >= out.length - 4) {
        let maxRef = maxEndOfIfd(dv, out.length, ifd0, le);
        if (exifPtr) maxRef = Math.max(maxRef, maxEndOfIfd(dv, out.length, exifPtr, le));
        if (gpsPtr) maxRef = Math.max(maxRef, maxEndOfIfd(dv, out.length, gpsPtr, le));
        if (maxRef <= thumbOff) {
          dv.setUint32(nextOffPos, 0, le);
          return out.slice(0, thumbOff);
        }
      }
    }
  }
  return out;
}

// ---- EXIF injection into JPEG and WebP ----

export function injectJpegExif(jpegBytes, tiff) {
  if (!tiff || tiff.length > MAX_JPEG_APP1_TIFF) return null;
  if (jpegBytes.length < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) return null;
  let insertAt = 2;
  const dv = new DataView(jpegBytes.buffer, jpegBytes.byteOffset, jpegBytes.byteLength);
  // Keep JFIF APP0 right after SOI when present, and place EXIF APP1 right after it.
  if (jpegBytes[2] === 0xff && jpegBytes[3] === 0xe0 && jpegBytes.length >= 6) {
    const app0Len = dv.getUint16(4);
    if (app0Len >= 2 && 4 + app0Len <= jpegBytes.length) insertAt = 4 + app0Len;
  }
  const segLen = 2 + EXIF_HEADER.length + tiff.length;
  const app1 = new Uint8Array(2 + segLen);
  app1[0] = 0xff; app1[1] = 0xe1;
  app1[2] = (segLen >>> 8) & 0xff; app1[3] = segLen & 0xff;
  app1.set(EXIF_HEADER, 4);
  app1.set(tiff, 10);

  const out = new Uint8Array(jpegBytes.length + app1.length);
  out.set(jpegBytes.subarray(0, insertAt), 0);
  out.set(app1, insertAt);
  out.set(jpegBytes.subarray(insertAt), insertAt + app1.length);
  return out;
}

export function injectWebpExif(webpBytes, tiff, width, height) {
  if (!tiff || webpBytes.length < 16 || width < 1 || height < 1) return null;
  if (fourcc(webpBytes, 0) !== 'RIFF' || fourcc(webpBytes, 8) !== 'WEBP') return null;

  const firstChunk = fourcc(webpBytes, 12);
  const exifPad = tiff.length & 1;
  const exifChunk = new Uint8Array(8 + tiff.length + exifPad);
  exifChunk.set([0x45, 0x58, 0x49, 0x46], 0); // "EXIF"
  new DataView(exifChunk.buffer).setUint32(4, tiff.length, true);
  exifChunk.set(tiff, 8);

  let bodyParts;
  if (firstChunk === 'VP8X') {
    const copy = new Uint8Array(webpBytes.subarray(12));
    if (copy.length < 18) return null;
    copy[8] |= 0x08; // set EXIF metadata flag in VP8X
    bodyParts = [copy, exifChunk];
  } else {
    let flags = 0x08; // EXIF metadata flag
    // VP8L lossless bitstream stores the alpha flag in bit 4 of byte 24 (header + 4).
    if (firstChunk === 'VP8L' && webpBytes.length >= 25 && (webpBytes[24] & 0x10)) flags |= 0x10;
    const vp8x = new Uint8Array(18);
    vp8x.set([0x56, 0x50, 0x38, 0x58], 0); // "VP8X"
    new DataView(vp8x.buffer).setUint32(4, 10, true);
    vp8x[8] = flags;
    const w1 = width - 1, h1 = height - 1;
    vp8x[12] = w1 & 0xff; vp8x[13] = (w1 >> 8) & 0xff; vp8x[14] = (w1 >> 16) & 0xff;
    vp8x[15] = h1 & 0xff; vp8x[16] = (h1 >> 8) & 0xff; vp8x[17] = (h1 >> 16) & 0xff;
    bodyParts = [vp8x, webpBytes.subarray(12), exifChunk];
  }

  const bodyLen = bodyParts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(12 + bodyLen);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  new DataView(out.buffer).setUint32(4, 4 + bodyLen, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // "WEBP"
  let pos = 12;
  for (const part of bodyParts) { out.set(part, pos); pos += part.length; }
  return out;
}

// ---- MP4 / MOV container metadata extraction and splicing ----

// Reads only top-level box headers via File.slice so large mdat payloads stay off the JS heap,
// then copies udta and meta boxes from moov (carrying Apple QuickTime and Android GPS/camera tags).
export async function extractMp4MetaBoxes(file) {
  try {
    const moovBox = await findTopBox(file, 'moov');
    if (!moovBox || moovBox.size > MAX_MP4_MOOV_READ) return [];
    const moov = new Uint8Array(await file.slice(moovBox.start, moovBox.end).arrayBuffer());
    const kept = [];
    let total = 0;
    for (const child of iterBoxes(moov, moovBox.headerLen, moov.length)) {
      if ((child.type === 'udta' || child.type === 'meta') && total + child.size <= MAX_MP4_META_COPY) {
        kept.push(moov.slice(child.start, child.end));
        total += child.size;
      }
    }
    return kept;
  } catch {
    return [];
  }
}

const MP4_CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']);

function shiftChunkOffsets(u8, start, end, threshold, delta) {
  for (const b of iterBoxes(u8, start, end)) {
    if (MP4_CONTAINERS.has(b.type)) {
      shiftChunkOffsets(u8, b.start + b.headerLen, b.end, threshold, delta);
    } else if (b.type === 'stco') {
      const base = b.start + b.headerLen;
      if (base + 8 > b.end) continue;
      const count = readU32BE(u8, base + 4);
      for (let i = 0; i < count; i++) {
        const pos = base + 8 + i * 4;
        if (pos + 4 > b.end) break;
        const val = readU32BE(u8, pos);
        if (val >= threshold) writeU32BE(u8, pos, val + delta);
      }
    } else if (b.type === 'co64') {
      const base = b.start + b.headerLen;
      if (base + 8 > b.end) continue;
      const count = readU32BE(u8, base + 4);
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      for (let i = 0; i < count; i++) {
        const pos = base + 8 + i * 8;
        if (pos + 8 > b.end) break;
        const val = Number(dv.getBigUint64(pos, false));
        if (val >= threshold) dv.setBigUint64(pos, BigInt(val + delta), false);
      }
    }
  }
}

// Replaces moov-level udta/meta in a fastStart MP4 with the source file's udta/meta boxes and
// shifts stco/co64 chunk offsets so mdat pointers remain valid.
export function spliceMp4MetaBoxes(mp4Bytes, metaBoxes) {
  if (!metaBoxes?.length) return mp4Bytes;
  try {
    const top = iterBoxes(mp4Bytes, 0, mp4Bytes.length);
    const moov = top.find(b => b.type === 'moov');
    if (!moov || moov.headerLen !== 8) return mp4Bytes;
    const children = iterBoxes(mp4Bytes, moov.start + 8, moov.end);
    const keptChildren = children.filter(b => b.type !== 'udta' && b.type !== 'meta');
    const keptLen = keptChildren.reduce((s, b) => s + b.size, 0);
    const addedLen = metaBoxes.reduce((s, b) => s + b.length, 0);
    const newMoovSize = 8 + keptLen + addedLen;
    if (newMoovSize > 0xffffffff) return mp4Bytes;
    const delta = newMoovSize - moov.size;

    const out = new Uint8Array(mp4Bytes.length + delta);
    let pos = 0;
    out.set(mp4Bytes.subarray(0, moov.start), pos); pos += moov.start;
    const newMoovStart = pos;
    writeU32BE(out, pos, newMoovSize);
    out.set([0x6d, 0x6f, 0x6f, 0x76], pos + 4); // "moov"
    pos += 8;
    for (const b of keptChildren) {
      out.set(mp4Bytes.subarray(b.start, b.end), pos);
      pos += b.size;
    }
    for (const box of metaBoxes) {
      out.set(box, pos);
      pos += box.length;
    }
    const newMoovEnd = pos;
    out.set(mp4Bytes.subarray(moov.end), pos);
    if (delta !== 0) shiftChunkOffsets(out, newMoovStart + 8, newMoovEnd, moov.end, delta);
    return out;
  } catch {
    return mp4Bytes;
  }
}
