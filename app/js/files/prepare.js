// @ts-check
// On-device media preparation before AES-256-GCM encryption:
// - Pictures: header sniff, sequential decode queue, resize long edge > 2500 px
//   (or convert HEIC/AVIF/BMP/TIFF) to upright JPEG/WebP with EXIF preserved,
//   plus a 400 px JPEG thumbnail (~30 kB). Smaller JPEG/PNG/WebP and all GIFs
//   stay unchanged.
// - Videos: lazy-loaded mediabunny + WebCodecs 720p H.264 MP4 (1.5 Mbps, 30 fps
//   cap, fastStart, AAC passthrough, QuickTime/MP4 creation+GPS metadata) for
//   clips > 2 MB, 5-minute duration cap, 400 px JPEG frame thumbnail.
// - General files: 50 MB cap checked on raw byte size.

import {
  extractImageExif,
  extractMp4MetaBoxes,
  injectJpegExif,
  injectWebpExif,
  isAnimatedImage,
  patchExifForCanvas,
  pngMayHaveAlpha,
  readExifOrientation,
  spliceMp4MetaBoxes,
} from "./media-meta.js";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_MEDIA_DURATION_MS,
  mimeFromName,
} from "./crypto.js";

const PHOTO_MAX_LONG = 2500;
const THUMB_MAX_LONG = 400;
const MAX_WEBP_SIDE = 16383;
// Stay under iOS Safari's 16.7 MP canvas memory ceiling.
const MAX_CANVAS_PIXELS = 16_000_000;
const VIDEO_MIN_COMPRESS_BYTES = 2 * 1024 * 1024;
const VIDEO_MAX_DURATION_S = MAX_MEDIA_DURATION_MS / 1000;
const VIDEO_MAX_LONG = 1280;
const VIDEO_BITRATE = 1_500_000;
const VIDEO_MAX_ENCODE_MS = 90_000;
const VIDEO_DEMUX_EXTS = new Set([".mp4", ".m4v", ".mov", ".webm", ".mkv"]);
const MP4_META_EXTS = new Set([".mp4", ".m4v", ".mov"]);
const NON_UNIVERSAL_IMAGE_EXTS = new Set([".heic", ".heif", ".avif", ".bmp", ".tif", ".tiff"]);
const IMAGE_EXTS = new Set([
  ".jpg", ".jpeg", ".jfif", ".png", ".gif", ".webp", ".bmp", ".tif", ".tiff", ".avif", ".heic", ".heif",
]);
const VIDEO_EXTS = new Set([".mp4", ".m4v", ".webm", ".mov", ".avi", ".mkv", ".3gp", ".3g2"]);

const EXT_FOR_MIME = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/pjpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/tiff": ".tiff",
  "image/avif": ".avif",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/webm": ".webm",
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/wav": ".wav",
  "application/pdf": ".pdf",
};

/** @type {Promise<boolean> | null} */
let webpSupportPromise = null;
/** @type {Promise<any> | null} */
let mediabunnyPromise = null;
/** Sequential decode/encode queue so multi-photo picks never spike mobile RAM. @type {Promise<any>} */
let prepQueue = Promise.resolve();

/**
 * Adjust a media `<input type="file">` accept attribute for Android photo
 * picker compatibility and iOS HEIC canvas limits (ported from Yap).
 * @param {HTMLInputElement} input
 */
export function fitAcceptToDevice(input) {
  const isIOS =
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  let entries = (input.accept || "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
  if (/Android/i.test(navigator.userAgent)) {
    entries = entries.filter((e) => e.includes("/"));
  } else if (isIOS) {
    entries = entries.filter((e) => !/hei[cf]$/i.test(e));
  }
  input.accept = entries.join(",");
}

/** @param {string} name */
function extOf(name) {
  const dot = (name || "").lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

/**
 * Give pasted or nameless files a sensible filename and MIME type.
 * @param {File} picked
 * @returns {File}
 */
export function normalizePickedFile(picked) {
  let name = picked.name || "attachment";
  let type = picked.type || "";
  let ext = extOf(name);
  if (!ext && type && /** @type {Record<string, string>} */ (EXT_FOR_MIME)[type]) {
    name += /** @type {Record<string, string>} */ (EXT_FOR_MIME)[type];
    ext = extOf(name);
  }
  if (ext === ".jfif") {
    name = name.slice(0, -5) + ".jpg";
    type = type || "image/jpeg";
    ext = ".jpg";
  }
  if (!type) type = mimeFromName(name);
  return name === picked.name && type === picked.type
    ? picked
    : new File([picked], name, { type, lastModified: picked.lastModified });
}

function canEncodeWebp() {
  webpSupportPromise ??= new Promise((resolve) => {
    try {
      const c = document.createElement("canvas");
      c.width = c.height = 1;
      c.toBlob(
        (blob) => {
          c.width = c.height = 0;
          resolve(blob?.type === "image/webp");
        },
        "image/webp",
        0.8
      );
    } catch {
      resolve(false);
    }
  });
  return webpSupportPromise;
}

export function canCompressVideo() {
  return typeof VideoEncoder === "function" && typeof VideoDecoder === "function";
}

function loadMediabunny() {
  if (!mediabunnyPromise) {
    const url = new URL("../../vendor/lazy/mediabunny.min.js", import.meta.url).href;
    mediabunnyPromise = import(url).catch((err) => {
      mediabunnyPromise = null;
      throw err;
    });
  }
  return mediabunnyPromise;
}

/**
 * Inspect leading bytes of a picture to identify container format and header size.
 * @param {ArrayBuffer} bytes
 */
function sniffImageHeader(bytes) {
  const u8 = new Uint8Array(bytes);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.length >= 24 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) {
    return { format: "png", width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  if (u8.length >= 10 && u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38) {
    return { format: "gif", width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
  }
  if (
    u8.length >= 30 &&
    u8[0] === 0x52 &&
    u8[1] === 0x49 &&
    u8[2] === 0x46 &&
    u8[3] === 0x46 &&
    u8[8] === 0x57 &&
    u8[9] === 0x45 &&
    u8[10] === 0x42 &&
    u8[11] === 0x50
  ) {
    const chunk = String.fromCharCode(u8[12], u8[13], u8[14], u8[15]);
    if (chunk === "VP8X" && u8.length >= 30) {
      const w = 1 + (u8[24] | (u8[25] << 8) | (u8[26] << 16));
      const h = 1 + (u8[27] | (u8[28] << 8) | (u8[29] << 16));
      return { format: "webp", width: w, height: h };
    }
    if (chunk === "VP8L" && u8.length >= 25) {
      const bits = dv.getUint32(21, true);
      return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8 " && u8.length >= 30) {
      return {
        format: "webp",
        width: dv.getUint16(26, true) & 0x3fff,
        height: dv.getUint16(28, true) & 0x3fff,
      };
    }
    return { format: "webp", width: 0, height: 0 };
  }
  if (u8.length >= 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) {
    let off = 2;
    while (off + 9 < u8.length) {
      if (u8[off] !== 0xff) {
        off++;
        continue;
      }
      const marker = u8[off + 1];
      if (marker === 0xff) {
        off++;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        off += 2;
        continue;
      }
      const segLen = dv.getUint16(off + 2);
      if (segLen < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        return { format: "jpeg", width: dv.getUint16(off + 7), height: dv.getUint16(off + 5) };
      }
      off += 2 + segLen;
    }
    return { format: "jpeg", width: 0, height: 0 };
  }
  if (u8.length >= 26 && u8[0] === 0x42 && u8[1] === 0x4d) {
    return { format: "bmp", width: Math.abs(dv.getInt32(18, true)), height: Math.abs(dv.getInt32(22, true)) };
  }
  if (
    u8.length >= 8 &&
    ((u8[0] === 0x49 && u8[1] === 0x49 && u8[2] === 0x2a && u8[3] === 0x00) ||
      (u8[0] === 0x4d && u8[1] === 0x4d && u8[2] === 0x00 && u8[3] === 0x2a))
  ) {
    return { format: "tiff", width: 0, height: 0 };
  }
  if (u8.length >= 12 && u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70) {
    const brand = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]);
    if (["avif", "avis", "heic", "heix", "hevc", "mif1", "msf1"].includes(brand)) {
      return { format: "bmff-image", width: 0, height: 0 };
    }
  }
  return null;
}

/** @param {Blob} file */
async function decodeImage(file) {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      // Fall through to HTMLImageElement.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** @param {any} img */
function closeDecoded(img) {
  if (img && typeof img.close === "function") img.close();
}

/**
 * Draw any decoded image or video frame into a `<= 400 px` JPEG thumbnail (~30 kB).
 * @param {CanvasImageSource} source @param {number} srcW @param {number} srcH
 * @returns {Promise<Uint8Array | null>}
 */
async function buildThumbnail(source, srcW, srcH) {
  if (!srcW || !srcH) return null;
  const scale = Math.min(1, THUMB_MAX_LONG / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0, w, h);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.78));
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    canvas.width = canvas.height = 0;
  }
}

/** @param {CanvasRenderingContext2D} ctx @param {number} w @param {number} h */
function canvasHasTransparency(ctx, w, h) {
  const scale = Math.min(1, 256 / Math.max(w, h));
  const sw = Math.max(1, Math.round(w * scale));
  const sh = Math.max(1, Math.round(h * scale));
  const probe = document.createElement("canvas");
  probe.width = sw;
  probe.height = sh;
  try {
    const pctx = probe.getContext("2d");
    if (!pctx) return true;
    pctx.drawImage(ctx.canvas, 0, 0, sw, sh);
    const data = pctx.getImageData(0, 0, sw, sh).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 255) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    probe.width = probe.height = 0;
  }
}

/**
 * @param {Blob} blob @param {Uint8Array | null} rawExif
 * @param {number} width @param {number} height @param {boolean} resetOrientation
 */
async function attachExifToBlob(blob, rawExif, width, height, resetOrientation = true) {
  if (!rawExif) return blob;
  const patched = patchExifForCanvas(rawExif, width, height, { resetOrientation });
  if (!patched) return blob;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const merged =
    blob.type === "image/webp"
      ? injectWebpExif(bytes, patched, width, height)
      : blob.type === "image/jpeg"
        ? injectJpegExif(bytes, patched)
        : null;
  return merged ? new Blob([merged], { type: blob.type }) : blob;
}

/**
 * Prepare a picture: keep smaller JPEG/PNG/WebP and all GIFs unchanged, resize
 * photos over 2500 px (when `!keepOriginal`) or convert HEIC/AVIF/BMP/TIFF to
 * upright JPEG/WebP with EXIF preserved, and build a 400 px JPEG thumbnail.
 * @param {File} file
 * @param {{ keepOriginal: boolean }} opts
 */
async function preparePicture(file, { keepOriginal }) {
  const head = await file.slice(0, 65536).arrayBuffer();
  const sniff = sniffImageHeader(head);
  if (!sniff) {
    // Unknown or SVG image: fall back to general file handling if under 50 MB.
    if (file.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`"${file.name}" is larger than 50 MB`);
    }
    return {
      plainBytes: new Uint8Array(await file.arrayBuffer()),
      name: file.name,
      type: file.type || mimeFromName(file.name),
    };
  }

  const ext = extOf(file.name);
  const animated = await isAnimatedImage(file, sniff.format);
  const needsConvert =
    sniff.format === "bmff-image" ||
    sniff.format === "bmp" ||
    sniff.format === "tiff" ||
    NON_UNIVERSAL_IMAGE_EXTS.has(ext);

  let decoded = null;
  const canvas = document.createElement("canvas");
  try {
    decoded = await decodeImage(file);
    const srcW = /** @type {any} */ (decoded).width || /** @type {any} */ (decoded).naturalWidth;
    const srcH = /** @type {any} */ (decoded).height || /** @type {any} */ (decoded).naturalHeight;
    if (!srcW || !srcH) throw new Error(`Could not decode "${file.name}"`);

    const thumbBytes = await buildThumbnail(decoded, srcW, srcH);

    // Keep GIFs, animated images, and <= 2500 px universal formats (or Keep original) unchanged.
    const needsResize = !keepOriginal && !animated && Math.max(srcW, srcH) > PHOTO_MAX_LONG;
    if (!needsConvert && !needsResize) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`"${file.name}" is larger than 50 MB`);
      }
      return {
        plainBytes: new Uint8Array(await file.arrayBuffer()),
        name: file.name,
        type: file.type || mimeFromName(file.name),
        w: srcW,
        h: srcH,
        thumbBytes,
      };
    }

    const rawExif = await extractImageExif(file, sniff.format);
    let resetOrientation = true;
    if (rawExif && sniff.width && sniff.height && sniff.width !== sniff.height) {
      const orient = readExifOrientation(rawExif);
      if (orient >= 5 && orient <= 8 && (srcW > srcH) === (sniff.width > sniff.height)) {
        resetOrientation = false;
      }
    }

    const maxLong = keepOriginal ? MAX_WEBP_SIDE : PHOTO_MAX_LONG;
    const scale = Math.min(
      1,
      maxLong / Math.max(1, srcW, srcH),
      Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, srcW * srcH)),
      MAX_WEBP_SIDE / Math.max(1, srcW),
      MAX_WEBP_SIDE / Math.max(1, srcH)
    );
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error(`Could not prepare "${file.name}"`);
    ctx.drawImage(decoded, 0, 0, outW, outH);

    let hasAlpha = false;
    if (sniff.format === "png") {
      hasAlpha = (await pngMayHaveAlpha(file)) && canvasHasTransparency(ctx, outW, outH);
    } else if (sniff.format === "webp" || sniff.format === "bmff-image") {
      hasAlpha = canvasHasTransparency(ctx, outW, outH);
    }

    const webpOk = await canEncodeWebp();
    const targetMime = hasAlpha ? (webpOk ? "image/webp" : "image/png") : "image/jpeg";
    const quality = targetMime === "image/webp" ? 0.85 : 0.86;
    let blob = await new Promise((resolve) => canvas.toBlob(resolve, targetMime, quality));
    if (!blob || (targetMime !== "image/png" && blob.type !== targetMime)) {
      blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.86));
    }
    if (!blob) throw new Error(`Could not encode "${file.name}"`);
    if (blob.type === "image/jpeg" || blob.type === "image/webp") {
      blob = await attachExifToBlob(blob, rawExif, outW, outH, resetOrientation);
    }
    if (blob.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`"${file.name}" is larger than 50 MB`);
    }

    const baseName = file.name.replace(/\.[^.]+$/, "") || "photo";
    const outExt = blob.type === "image/webp" ? ".webp" : blob.type === "image/png" ? ".png" : ".jpg";
    return {
      plainBytes: new Uint8Array(await blob.arrayBuffer()),
      name: baseName + outExt,
      type: blob.type,
      w: outW,
      h: outH,
      thumbBytes,
    };
  } finally {
    closeDecoded(decoded);
    canvas.width = canvas.height = 0;
  }
}

/**
 * Probe video dimensions, duration, and capture a 400 px JPEG poster frame.
 * @param {Blob} blob
 * @returns {Promise<{ w: number, h: number, ms: number, thumbBytes: Uint8Array | null }>}
 */
async function probeVideoAndThumb(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = url;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("video metadata timeout")), 10000);
      video.onloadeddata = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
      video.onerror = () => {
        clearTimeout(timer);
        reject(new Error("video decode failed"));
      };
    });
    const w = video.videoWidth || 0;
    const h = video.videoHeight || 0;
    const ms = Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : 0;
    const thumbBytes = w && h ? await buildThumbnail(video, w, h) : null;
    return { w, h, ms, thumbBytes };
  } catch {
    return { w: 0, h: 0, ms: 0, thumbBytes: null };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Compress a video > 2 MB into upright 720p H.264 MP4 (1.5 Mbps, 30 fps cap,
 * fastStart) with direct AAC audio passthrough and preserved QuickTime/MP4
 * creation and GPS metadata. Falls back to the original file whenever
 * WebCodecs is unavailable or audio cannot pass through without dropping sound.
 *
 * @param {File} file
 * @param {{ signal?: AbortSignal, onProgress?: (fraction: number) => void }} opts
 */
async function compressVideo720p(file, { signal, onProgress = () => {} } = {}) {
  if (!canCompressVideo() || file.size <= VIDEO_MIN_COMPRESS_BYTES) {
    return { file, compressed: false, durationMs: 0, width: 0, height: 0 };
  }
  const ext = extOf(file.name);
  if (!VIDEO_DEMUX_EXTS.has(ext)) {
    return { file, compressed: false, durationMs: 0, width: 0, height: 0 };
  }
  let input = null;
  let conversion = null;
  let watchdog = 0;
  /** @type {(() => void) | null} */
  let onAbort = null;
  try {
    const mb = await loadMediabunny();
    const rawMetaBoxes = MP4_META_EXTS.has(ext) ? await extractMp4MetaBoxes(file) : [];
    input = new mb.Input({
      formats: [mb.MP4, mb.QTFF, mb.WEBM, mb.MATROSKA],
      source: new mb.BlobSource(file),
    });

    const [duration, vTrack, aTrack, srcTags] = await Promise.all([
      input.computeDuration(),
      input.getPrimaryVideoTrack(),
      input.getPrimaryAudioTrack(),
      input.getMetadataTags().catch(() => null),
    ]);
    if (!vTrack || !Number.isFinite(duration) || duration <= 0) {
      return { file, compressed: false, durationMs: 0, width: 0, height: 0 };
    }
    const durationMs = Math.round(duration * 1000);
    if (duration > VIDEO_MAX_DURATION_S) {
      throw new Error(`"${file.name}" is longer than 5 minutes`);
    }

    const dw = vTrack.displayWidth;
    const dh = vTrack.displayHeight;
    if (!dw || !dh) return { file, compressed: false, durationMs, width: 0, height: 0 };

    const scale = Math.min(1, VIDEO_MAX_LONG / Math.max(dw, dh));
    const targetW = Math.max(2, Math.floor((dw * scale) / 2) * 2);
    const targetH = Math.max(2, Math.floor((dh * scale) / 2) * 2);

    const origBitrate = (file.size * 8) / duration;
    if (
      origBitrate <= VIDEO_BITRATE * 1.35 &&
      dw <= targetW &&
      dh <= targetH &&
      vTrack.rotation === 0 &&
      file.size <= MAX_ATTACHMENT_BYTES
    ) {
      return { file, compressed: false, durationMs, width: dw, height: dh };
    }

    let capFps = false;
    try {
      const stats = await vTrack.computePacketStats(120);
      if (stats?.averagePacketRate > 35) capFps = true;
    } catch {
      // Keep source frame rate.
    }

    const canEncode = await mb.canEncodeVideo("avc", {
      width: targetW,
      height: targetH,
      bitrate: VIDEO_BITRATE,
    });
    if (!canEncode || signal?.aborted) {
      return { file, compressed: false, durationMs, width: dw, height: dh };
    }

    const target = new mb.BufferTarget();
    const output = new mb.Output({
      format: new mb.Mp4OutputFormat({ fastStart: "in-memory" }),
      target,
    });

    const validCreationTime =
      srcTags?.creationTime instanceof Date && srcTags.creationTime.getTime() > Date.UTC(1904, 0, 2)
        ? srcTags.creationTime
        : null;
    const tags = rawMetaBoxes.length
      ? { creationTime: validCreationTime }
      : srcTags
        ? { ...srcTags, creationTime: validCreationTime }
        : { creationTime: null };

    conversion = await mb.Conversion.init({
      input,
      output,
      tracks: "primary",
      tags,
      video: {
        codec: "avc",
        width: targetW,
        height: targetH,
        fit: "fill",
        allowTransformationMetadata: false,
        bitrate: VIDEO_BITRATE,
        forceTranscode: true,
        ...(capFps ? { frameRate: 30 } : {}),
      },
      // Leave audio options empty for direct AAC passthrough (works on iOS Safari without AudioEncoder).
      audio: aTrack ? {} : { discard: true },
      showWarnings: false,
    });

    const videoDiscarded = conversion.discardedTracks.some((d) => d.track.type === "video");
    const audioDiscarded = Boolean(aTrack) && conversion.discardedTracks.some((d) => d.track.type === "audio");
    if (!conversion.isValid || videoDiscarded || audioDiscarded) {
      return { file, compressed: false, durationMs, width: dw, height: dh };
    }

    let timedOut = false;
    const startedAt = performance.now();
    const cancelSlow = () => {
      timedOut = true;
      conversion?.cancel().catch(() => {});
    };
    watchdog = setTimeout(cancelSlow, VIDEO_MAX_ENCODE_MS);
    if (signal) {
      onAbort = () => {
        conversion?.cancel().catch(() => {});
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }

    conversion.onProgress = (p) => {
      onProgress(p);
      const elapsed = performance.now() - startedAt;
      if (elapsed > 6000 && p > 0.02 && elapsed / p > VIDEO_MAX_ENCODE_MS) cancelSlow();
    };

    await conversion.execute();
    if (signal?.aborted || timedOut || !target.buffer) {
      return { file, compressed: false, durationMs, width: dw, height: dh };
    }

    let outBytes = new Uint8Array(target.buffer);
    if (rawMetaBoxes.length) outBytes = spliceMp4MetaBoxes(outBytes, rawMetaBoxes);
    if (outBytes.byteLength <= 0 || outBytes.byteLength >= file.size * 0.92) {
      return { file, compressed: false, durationMs, width: dw, height: dh };
    }

    const baseName = file.name.replace(/\.[^.]+$/, "") || "video";
    return {
      file: new File([outBytes], baseName + ".mp4", { type: "video/mp4", lastModified: file.lastModified }),
      compressed: true,
      durationMs,
      width: targetW,
      height: targetH,
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes("longer than 5 minutes")) throw err;
    return { file, compressed: false, durationMs: 0, width: 0, height: 0 };
  } finally {
    if (watchdog) clearTimeout(watchdog);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    try {
      input?.dispose();
    } catch {
      // Ignore cleanup errors.
    }
  }
}

/**
 * Prepare a video: compress to 720p H.264 MP4 when `!keepOriginal` and > 2 MB,
 * enforce the 5-minute duration cap and 50 MB post-compression cap, and capture
 * a 400 px JPEG frame thumbnail.
 * @param {File} file
 * @param {{ keepOriginal: boolean, onProgress?: (fraction: number) => void, signal?: AbortSignal }} opts
 */
async function prepareVideo(file, { keepOriginal, onProgress, signal }) {
  let finalFile = file;
  let w = 0;
  let h = 0;
  let ms = 0;

  if (!keepOriginal && file.size > VIDEO_MIN_COMPRESS_BYTES) {
    const res = await compressVideo720p(file, { signal, onProgress });
    finalFile = res.file;
    if (res.width) w = res.width;
    if (res.height) h = res.height;
    if (res.durationMs) ms = res.durationMs;
  }

  const probed = await probeVideoAndThumb(finalFile);
  if (!w && probed.w) w = probed.w;
  if (!h && probed.h) h = probed.h;
  if (!ms && probed.ms) ms = probed.ms;

  if (ms > MAX_MEDIA_DURATION_MS) {
    throw new Error(`"${file.name}" is longer than 5 minutes`);
  }
  if (finalFile.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`"${file.name}" is larger than 50 MB`);
  }

  return {
    plainBytes: new Uint8Array(await finalFile.arrayBuffer()),
    name: finalFile.name,
    type: finalFile.type || mimeFromName(finalFile.name),
    w: w || undefined,
    h: h || undefined,
    ms: ms || undefined,
    thumbBytes: probed.thumbBytes,
  };
}

/**
 * Prepare any picked, pasted, dropped, or shared file sequentially so large
 * batches never spike mobile canvas or decoder memory.
 *
 * @param {File} rawFile
 * @param {{ keepOriginal?: boolean, onProgress?: (fraction: number) => void, signal?: AbortSignal }} [opts]
 * @returns {Promise<{
 *   plainBytes: Uint8Array,
 *   name: string,
 *   type: string,
 *   w?: number,
 *   h?: number,
 *   ms?: number,
 *   peaks?: string,
 *   thumbBytes?: Uint8Array | null,
 * }>}
 */
export function prepareAttachmentFile(rawFile, opts = {}) {
  const run = async () => {
    const file = normalizePickedFile(rawFile);
    if (file.size <= 0) {
      throw new Error(`"${file.name}" is empty`);
    }
    const ext = extOf(file.name);
    const keepOriginal = Boolean(opts.keepOriginal);

    if ((file.type.startsWith("image/") && file.type !== "image/svg+xml") || IMAGE_EXTS.has(ext)) {
      return preparePicture(file, { keepOriginal });
    }
    if (file.type.startsWith("video/") || VIDEO_EXTS.has(ext)) {
      return prepareVideo(file, {
        keepOriginal,
        onProgress: opts.onProgress,
        signal: opts.signal,
      });
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`"${file.name}" is larger than 50 MB`);
    }
    return {
      plainBytes: new Uint8Array(await file.arrayBuffer()),
      name: file.name,
      type: file.type || mimeFromName(file.name),
    };
  };

  const next = prepQueue.catch(() => {}).then(run);
  prepQueue = next.catch(() => {});
  return next;
}
