// @ts-check
// Per-blob AES-256-GCM encryption and pure attachment metadata helpers.
// Each full attachment and each 400 px thumbnail gets its own random 128-bit id
// and random 256-bit key so space membership changes only re-encrypt meta.sealed.

import { RESERVED } from "../model/backup.js";

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const MAX_MEDIA_DURATION_MS = 5 * 60 * 1000;
const IV_BYTES = 12;
const FORBIDDEN_DISK_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;

/** @typedef {import("../storage/idb.js").AttachmentMeta} AttachmentMeta */

/** @param {unknown} id @returns {id is string} */
export function isFileId(id) {
  return typeof id === "string" && /^[0-9a-f]{32}$/.test(id);
}

/** Generate a 32-char lowercase hex blob id (128-bit random). */
export function randomFileId() {
  const buf = crypto.getRandomValues(new Uint8Array(16));
  let out = "";
  for (let i = 0; i < buf.length; i++) out += buf[i].toString(16).padStart(2, "0");
  return out;
}

/** @param {Uint8Array} bytes @returns {string} */
function toBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** @param {string} b64 @returns {Uint8Array} */
function fromBase64Url(b64) {
  const norm = b64.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  const bin = atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Generate a random 256-bit AES-GCM key encoded as base64url. */
export function generateKeyB64() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * Encrypt plaintext bytes with AES-256-GCM (`IV (12) || ciphertext || tag (16)`).
 * @param {ArrayBuffer | Uint8Array} plainBytes
 * @param {string} [existingKeyB64]  Reuse an existing key when re-sealing disk files for Trash.
 * @returns {Promise<{ bytes: ArrayBuffer, key: string }>}
 */
export async function encryptBytes(plainBytes, existingKeyB64) {
  const keyB64 = existingKeyB64 || generateKeyB64();
  const rawKey = fromBase64Url(keyB64);
  const cryptoKey = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plainView = plainBytes instanceof Uint8Array ? plainBytes : new Uint8Array(plainBytes);
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, plainView)
  );
  const packed = new Uint8Array(IV_BYTES + cipher.byteLength);
  packed.set(iv, 0);
  packed.set(cipher, IV_BYTES);
  return { bytes: packed.buffer, key: keyB64 };
}

/**
 * Decrypt a packed AES-256-GCM blob (`IV (12) || ciphertext || tag (16)`).
 * @param {ArrayBuffer | Uint8Array} cipherBuf
 * @param {string} keyB64
 * @returns {Promise<ArrayBuffer>}
 */
export async function decryptBytes(cipherBuf, keyB64) {
  const packed = cipherBuf instanceof Uint8Array ? cipherBuf : new Uint8Array(cipherBuf);
  // 12-byte IV + 16-byte GCM auth tag is the minimum size (for a 0-byte payload).
  if (packed.byteLength < IV_BYTES + 16) {
    throw new Error("encrypted blob is truncated");
  }
  const iv = packed.subarray(0, IV_BYTES);
  const body = packed.subarray(IV_BYTES);
  const rawKey = fromBase64Url(keyB64);
  const cryptoKey = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["decrypt"]);
  return crypto.subtle.decrypt({ name: "AES-GCM", iv }, cryptoKey, body);
}

/**
 * Strip local-only properties (`diskName`, `localHandle`) so only canonical
 * metadata enters `meta.sealed`, conflict copies, and Trash snapshots.
 * @param {AttachmentMeta} entry
 * @returns {AttachmentMeta}
 */
export function wireAttachmentMeta(entry) {
  /** @type {AttachmentMeta} */
  const out = {
    id: entry.id,
    key: entry.key,
    name: entry.name,
    type: entry.type,
    size: entry.size,
  };
  if (typeof entry.w === "number" && entry.w > 0) out.w = Math.round(entry.w);
  if (typeof entry.h === "number" && entry.h > 0) out.h = Math.round(entry.h);
  if (typeof entry.ms === "number" && entry.ms > 0) out.ms = Math.round(entry.ms);
  if (typeof entry.peaks === "string" && entry.peaks) out.peaks = entry.peaks;
  if (isFileId(entry.thumb) && typeof entry.thumbKey === "string" && entry.thumbKey) {
    out.thumb = entry.thumb;
    out.thumbKey = entry.thumbKey;
    if (typeof entry.thumbSize === "number" && entry.thumbSize > 0) {
      out.thumbSize = Math.round(entry.thumbSize);
    }
  }
  return out;
}

/**
 * Validate an attachment array coming out of `meta.sealed`.
 * @param {unknown} raw
 * @returns {AttachmentMeta[]}
 */
export function sanitizeAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {AttachmentMeta[]} */
  const list = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const f = /** @type {any} */ (item);
    if (!isFileId(f.id) || typeof f.key !== "string" || !f.key) continue;
    if (typeof f.name !== "string" || !f.name) continue;
    list.push(
      wireAttachmentMeta({
        id: f.id,
        key: f.key,
        name: f.name,
        type: typeof f.type === "string" ? f.type : "application/octet-stream",
        size: typeof f.size === "number" && Number.isFinite(f.size) && f.size >= 0 ? Math.round(f.size) : 0,
        w: f.w,
        h: f.h,
        ms: f.ms,
        peaks: f.peaks,
        thumb: f.thumb,
        thumbKey: f.thumbKey,
        thumbSize: f.thumbSize,
      })
    );
  }
  return list;
}

/**
 * All distinct blob ids (full files + thumbnails) referenced by a note's attachments.
 * Sent in plain `meta.files` so the server can track head references for 30-day cleanup.
 * @param {AttachmentMeta[] | undefined} files
 * @returns {string[]}
 */
export function attachmentIdsOf(files) {
  if (!Array.isArray(files) || files.length === 0) return [];
  /** @type {Set<string>} */
  const ids = new Set();
  for (const f of files) {
    if (isFileId(f.id)) ids.add(f.id);
    if (isFileId(f.thumb)) ids.add(f.thumb);
  }
  return [...ids];
}

/** @param {Pick<AttachmentMeta, "type" | "peaks" | "name">} f */
export function isVoice(f) {
  if (typeof f.peaks === "string" && f.peaks.length > 0) return true;
  return (f.type || "").startsWith("audio/");
}

/** @param {Pick<AttachmentMeta, "type" | "name">} f */
export function isPicture(f) {
  return (f.type || "").startsWith("image/");
}

/** @param {Pick<AttachmentMeta, "type" | "name">} f */
export function isVideo(f) {
  return (f.type || "").startsWith("video/");
}

/** @param {Pick<AttachmentMeta, "type" | "name">} f */
export function isVisual(f) {
  return isPicture(f) || isVideo(f);
}

/** Short uppercase file extension badge for file chips and rows (e.g. "PDF", "ZIP"). @param {string} name */
export function extLabel(name) {
  const dot = (name || "").lastIndexOf(".");
  if (dot <= 0 || dot >= name.length - 1) return "FILE";
  const ext = name.slice(dot + 1).replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  return ext ? ext.slice(0, 5) : "FILE";
}

/** Fallback title when a note has no custom title and no text line. @param {AttachmentMeta[]} files */
export function summaryTitle(files) {
  if (!Array.isArray(files) || files.length === 0) return "untitled";
  const n = files.length;
  if (files.every(isPicture)) return n === 1 ? "1 picture" : n + " pictures";
  if (files.every(isVideo)) return n === 1 ? "1 video" : n + " videos";
  if (files.every(isVoice)) return n === 1 ? "Voice memo" : n + " voice memos";
  return n === 1 ? "1 file" : n + " files";
}

/** Format byte size compactly (e.g. "420 KB", "2.4 MB"). @param {number} bytes */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
  const mb = bytes / (1024 * 1024);
  return (mb >= 10 ? Math.round(mb) : mb.toFixed(1).replace(/\.0$/, "")) + " MB";
}

/** Format duration in milliseconds as m:ss. @param {number} ms */
export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round((ms || 0) / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m + ":" + (s < 10 ? "0" + s : String(s));
}

const MIME_BY_EXT = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".jfif": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".3gp": "video/3gpp",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
};

/** @param {string} name */
export function mimeFromName(name) {
  const dot = (name || "").lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = name.slice(dot).toLowerCase();
  return /** @type {Record<string, string>} */ (MIME_BY_EXT)[ext] || "application/octet-stream";
}

// Known text and source code extensions that drag-and-drop opens as notes on desktop.
const TEXT_DROP_EXTS = new Set([
  ".md", ".markdown", ".txt", ".text", ".log", ".csv", ".tsv", ".age",
  ".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx",
  ".html", ".htm", ".css", ".scss", ".less", ".xml", ".svg",
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env",
  ".c", ".h", ".cpp", ".hpp", ".cc", ".cs", ".java", ".kt", ".go", ".rs",
  ".py", ".rb", ".php", ".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd",
  ".sql", ".graphql", ".dockerfile", ".gitignore", ".editorconfig",
]);

/**
 * Classify a dropped file by filename and MIME type alone: returns `true`
 * (attach), `false` (open as a note), or `null` when the extension and type
 * are unknown so the caller should sniff up to 4096 bytes.
 * @param {string} name
 * @param {string} [type]
 * @returns {boolean | null}
 */
export function classifyDropByName(name, type = "") {
  const dot = (name || "").lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : "";
  if (ext === ".age") return false;
  if (/^(image|video|audio)\//.test(type) && type !== "image/svg+xml") return true;
  if (ext && TEXT_DROP_EXTS.has(ext)) return false;
  const guessed = mimeFromName(name);
  if (/^(image|video|audio)\//.test(guessed) && guessed !== "image/svg+xml") return true;
  if (
    guessed === "application/pdf" ||
    guessed === "application/zip" ||
    guessed === "application/gzip" ||
    guessed === "application/x-tar" ||
    guessed === "application/x-7z-compressed" ||
    guessed === "application/msword" ||
    guessed.startsWith("application/vnd.")
  ) {
    return true;
  }
  if (type.startsWith("text/")) return false;
  return null;
}

/**
 * Decide whether a dropped file should attach to the open note (media/binary)
 * or open as a text note (plain text, code, or `.age`).
 * @param {string} name
 * @param {string} [type]
 * @param {Uint8Array} [sample]
 */
export function shouldAttachOnDrop(name, type = "", sample) {
  const known = classifyDropByName(name, type);
  if (known !== null) return known;
  // Sniff sample bytes for NUL when extension is unknown.
  if (sample && sample.length > 0) {
    const len = Math.min(sample.length, 4096);
    for (let i = 0; i < len; i++) {
      if (sample[i] === 0) return true;
    }
    return false;
  }
  const dot = (name || "").lastIndexOf(".");
  return dot >= 0;
}

/**
 * Pick a safe, unique filename inside `<stem>/` on disk, adding `-2`, `-3`
 * suffixes before the extension when two attachments in one note share a name.
 * @param {string} rawName
 * @param {Set<string>} takenLower  Mutated with the chosen lowercase filename.
 */
export function pickDiskAttachmentName(rawName, takenLower) {
  let clean = (rawName || "file").replace(FORBIDDEN_DISK_CHARS, "_").trim();
  clean = clean.replace(/[. ]+$/, (tail) => "_".repeat(tail.length));
  if (!clean) clean = "file";
  const dot = clean.lastIndexOf(".");
  let stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : "";
  if (stem.length > 80) stem = stem.slice(0, 80);
  if (RESERVED.test(stem)) stem += "_";
  let candidate = stem + ext;
  if (!takenLower.has(candidate.toLowerCase())) {
    takenLower.add(candidate.toLowerCase());
    return candidate;
  }
  for (let n = 2; ; n++) {
    candidate = `${stem}-${n}${ext}`;
    if (!takenLower.has(candidate.toLowerCase())) {
      takenLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
}
