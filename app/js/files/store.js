// @ts-check
// Client-side attachment blob store, decryption URL caches, per-device settings,
// desktop space-folder `<stem>/` materialization, and local orphan cleanup.

import {
  deleteFileBlob,
  deleteFileBlobs,
  getAllFileBlobIds,
  getFileBlob,
  hasFileBlob,
  putFileBlob,
  updateFileBlobMeta,
} from "../storage/idb.js";
import {
  dirIn,
  fileIn,
  listDirectory,
  readFileBytes,
  removeEntry,
  writeFileBytes,
} from "../storage/fsa.js";
import {
  decryptBytes,
  encryptBytes,
  isFileId,
  isPicture,
  isVideo,
  mimeFromName,
  pickDiskAttachmentName,
  randomFileId,
} from "./crypto.js";

/** @typedef {import("../storage/idb.js").AttachmentMeta} AttachmentMeta */
/** @typedef {import("../storage/idb.js").BufferRecord} BufferRecord */

const DOWNLOAD_POLICY_KEY = "vrtti.files.downloadPolicy";
const KEEP_ORIGINAL_KEY = "vrtti.files.keepOriginal";
const LIST_THUMBS_KEY = "vrtti.files.listThumbs";

/**
 * Attachment entry synthesized from a local `<stem>/` archive directory when
 * opening a folder via `Open folder` without a synced IndexedDB record.
 * @typedef {AttachmentMeta & { localHandle?: any, localOnly?: true }} LocalAttachment
 */

export const fileEvents = new EventTarget();

/** @param {string} type @param {object} [detail] */
function emit(type, detail) {
  fileEvents.dispatchEvent(new CustomEvent(type, { detail }));
}

// ---- Per-device settings ---------------------------------------------------

/** True where `navigator.connection.type` exists (Chrome on Android). */
export function supportsWifiOnlySetting() {
  const conn = /** @type {any} */ (navigator).connection;
  return Boolean(conn && "type" in conn);
}

/** @returns {'always' | 'wifi' | 'tap'} */
export function getDownloadPolicy() {
  try {
    const raw = localStorage.getItem(DOWNLOAD_POLICY_KEY);
    if (raw === "tap") return "tap";
    if (raw === "wifi" && supportsWifiOnlySetting()) return "wifi";
  } catch {
    // Private browsing fallback.
  }
  return "always";
}

/** @param {'always' | 'wifi' | 'tap'} value */
export function setDownloadPolicy(value) {
  const next = value === "tap" || (value === "wifi" && supportsWifiOnlySetting()) ? value : "always";
  try {
    localStorage.setItem(DOWNLOAD_POLICY_KEY, next);
  } catch {
    // Ignore storage errors.
  }
  emit("settings", { key: "downloadPolicy", value: next });
}

/** @returns {boolean} */
export function getKeepOriginal() {
  try {
    return localStorage.getItem(KEEP_ORIGINAL_KEY) === "1";
  } catch {
    return false;
  }
}

/** @param {boolean} on */
export function setKeepOriginal(on) {
  try {
    localStorage.setItem(KEEP_ORIGINAL_KEY, on ? "1" : "0");
  } catch {
    // Ignore storage errors.
  }
  emit("settings", { key: "keepOriginal", value: Boolean(on) });
}

/** @returns {boolean} */
export function getListThumbs() {
  try {
    const raw = localStorage.getItem(LIST_THUMBS_KEY);
    return raw === null ? true : raw === "1";
  } catch {
    return true;
  }
}

/** @param {boolean} on */
export function setListThumbs(on) {
  try {
    localStorage.setItem(LIST_THUMBS_KEY, on ? "1" : "0");
  } catch {
    // Ignore storage errors.
  }
  emit("settings", { key: "listThumbs", value: Boolean(on) });
}

/** Whether pulled full blobs should download automatically on this device right now. */
export function shouldAutoDownloadFull() {
  const policy = getDownloadPolicy();
  if (policy === "always") return true;
  if (policy === "tap") return false;
  const conn = /** @type {any} */ (navigator).connection;
  return conn?.type === "wifi";
}

// ---- In-memory caches & transfer coordination ------------------------------

/** Decrypted 400 px thumbnail object URLs keyed by thumb id (or local archive key). @type {Map<string, string>} */
const thumbUrls = new Map();
/** Decrypted full-file object URLs keyed by attachment id. @type {Map<string, string>} */
const fullUrls = new Map();
/** Known locally available full-file ids (in IDB or on space-folder disk). @type {Set<string>} */
const knownLocalIds = new Set();
/** Blob ids currently being prepared/uploaded/held for Undo so orphan cleanup spares them. @type {Set<string>} */
const protectedBlobIds = new Set();
/** Live upload progress (0..1) per blob id. @type {Map<string, number>} */
const uploadProgress = new Map();
/** Live download progress (0..1) per blob id. @type {Map<string, number>} */
const downloadProgress = new Map();
/** Active upload promises per blob id. @type {Map<string, Promise<void>>} */
const inFlightUploads = new Map();
/** Active download promises per blob id. @type {Map<string, Promise<ArrayBuffer>>} */
const inFlightDownloads = new Map();
/** Active thumbnail load promises per thumb id. @type {Map<string, Promise<string | null>>} */
const inFlightThumbs = new Map();
/** Paired `<stem>/` local archive attachments per buffer id (`Open folder`). @type {Map<string, LocalAttachment[]>} */
const localArchiveMap = new Map();

/** @type {((id: string, onProgress?: (fraction: number) => void) => Promise<ArrayBuffer>) | null} */
let downloadFn = null;
/** @type {((opts: { id: string, bytes: ArrayBuffer, tusUrl?: string, onTusUrl?: (url: string | null) => void, onProgress?: (fraction: number) => void }) => Promise<void>) | null} */
let uploadFn = null;
/** @type {((space: string) => Promise<any | null>) | null} */
let spaceDirResolver = null;
/** @type {((space: string) => { mode: string }) | null} */
let spaceStorageResolver = null;

/**
 * Wire network transfer and space-folder resolvers once `sync` and `store` exist.
 * Keeps `files/store.js` free of circular imports with `sync/client.js` and `model/docs.js`.
 * @param {{
 *   download?: (id: string, onProgress?: (fraction: number) => void) => Promise<ArrayBuffer>,
 *   upload?: (opts: { id: string, bytes: ArrayBuffer, tusUrl?: string, onTusUrl?: (url: string | null) => void, onProgress?: (fraction: number) => void }) => Promise<void>,
 *   spaceDir?: (space: string) => Promise<any | null>,
 *   spaceStorage?: (space: string) => { mode: string },
 * }} deps
 */
export function configureFileStore(deps) {
  if (deps.download) downloadFn = deps.download;
  if (deps.upload) uploadFn = deps.upload;
  if (deps.spaceDir) spaceDirResolver = deps.spaceDir;
  if (deps.spaceStorage) spaceStorageResolver = deps.spaceStorage;
}

/** @param {string} id */
export function protectBlob(id) {
  if (id) protectedBlobIds.add(id);
}

/** @param {string} id */
export function unprotectBlob(id) {
  protectedBlobIds.delete(id);
}

/** @param {string} id @returns {number | undefined} */
export function getUploadProgress(id) {
  return uploadProgress.get(id);
}

/** @param {string} id @returns {number | undefined} */
export function getDownloadProgress(id) {
  return downloadProgress.get(id);
}

/** @param {string} id */
export function isLocallyAvailableSync(id) {
  return knownLocalIds.has(id) || fullUrls.has(id);
}

/**
 * Check IndexedDB and (for space-folder notes) disk to learn whether the full
 * blob is already on this device without loading its bytes.
 * @param {BufferRecord | undefined} record
 * @param {LocalAttachment} entry
 * @returns {Promise<boolean>}
 */
export async function checkLocalAvailability(record, entry) {
  if (entry.localHandle) {
    knownLocalIds.add(entry.id);
    return true;
  }
  if (knownLocalIds.has(entry.id) || fullUrls.has(entry.id)) return true;
  if (await hasFileBlob(entry.id)) {
    knownLocalIds.add(entry.id);
    return true;
  }
  const diskHandle = await getSpaceAttachmentHandle(record, entry);
  if (diskHandle) {
    try {
      await diskHandle.getFile();
      knownLocalIds.add(entry.id);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Encrypt and persist a newly prepared attachment (plus optional 400 px JPEG
 * thumbnail) into IndexedDB `files`, priming the in-memory thumbnail URL cache.
 * @param {{
 *   plainBytes: ArrayBuffer | Uint8Array,
 *   name: string,
 *   type: string,
 *   w?: number,
 *   h?: number,
 *   ms?: number,
 *   peaks?: string,
 *   thumbBytes?: ArrayBuffer | Uint8Array | null,
 * }} prepared
 * @returns {Promise<AttachmentMeta>}
 */
export async function storePreparedAttachment(prepared) {
  const id = randomFileId();
  protectBlob(id);
  const plainArr =
    prepared.plainBytes instanceof Uint8Array
      ? prepared.plainBytes
      : new Uint8Array(prepared.plainBytes);
  const encFull = await encryptBytes(plainArr);
  await putFileBlob({ id, bytes: encFull.bytes, onServer: false });
  knownLocalIds.add(id);

  /** @type {AttachmentMeta} */
  const meta = {
    id,
    key: encFull.key,
    name: prepared.name,
    type: prepared.type || "application/octet-stream",
    size: plainArr.byteLength,
  };
  if (prepared.w) meta.w = Math.round(prepared.w);
  if (prepared.h) meta.h = Math.round(prepared.h);
  if (prepared.ms) meta.ms = Math.round(prepared.ms);
  if (prepared.peaks) meta.peaks = prepared.peaks;

  if (prepared.thumbBytes) {
    const thumbId = randomFileId();
    protectBlob(thumbId);
    const thumbArr =
      prepared.thumbBytes instanceof Uint8Array
        ? prepared.thumbBytes
        : new Uint8Array(prepared.thumbBytes);
    const encThumb = await encryptBytes(thumbArr);
    await putFileBlob({ id: thumbId, bytes: encThumb.bytes, onServer: false });
    const thumbUrl = URL.createObjectURL(new Blob([thumbArr], { type: "image/jpeg" }));
    thumbUrls.set(thumbId, thumbUrl);
    meta.thumb = thumbId;
    meta.thumbKey = encThumb.key;
    meta.thumbSize = thumbArr.byteLength;
  }

  return meta;
}

/** Synchronous cache lookup for a thumbnail Object URL. @param {LocalAttachment} entry */
export function getThumbUrlSync(entry) {
  const key = entry.thumb || (entry.localHandle ? entry.id : "");
  return key ? thumbUrls.get(key) ?? null : null;
}

/**
 * Load (decrypting or downloading if missing) a 400 px thumbnail Object URL.
 * Cached in memory by `thumb` id so sidebar and gallery redraws stay free.
 * @param {LocalAttachment} entry
 * @param {{ download?: boolean }} [opts]
 * @returns {Promise<string | null>}
 */
export async function ensureThumbUrl(entry, { download = true } = {}) {
  if (entry.localHandle) {
    const cached = thumbUrls.get(entry.id);
    if (cached) return cached;
    if (!isPicture(entry) && !isVideo(entry)) return null;
    if (inFlightThumbs.has(entry.id)) return inFlightThumbs.get(entry.id) ?? null;
    const task = (async () => {
      try {
        const { bytes } = await readFileBytes(entry.localHandle);
        if (isPicture(entry)) {
          const url = URL.createObjectURL(new Blob([bytes], { type: entry.type || "image/jpeg" }));
          thumbUrls.set(entry.id, url);
          emit("blob", { id: entry.id });
          return url;
        }
        // Local archive video: capture a poster frame into a JPEG object URL.
        const url = await captureVideoThumbUrl(bytes, entry.type || "video/mp4");
        if (url) {
          thumbUrls.set(entry.id, url);
          emit("blob", { id: entry.id });
        }
        return url;
      } catch {
        return null;
      } finally {
        inFlightThumbs.delete(entry.id);
      }
    })();
    inFlightThumbs.set(entry.id, task);
    return task;
  }

  if (!entry.thumb || !entry.thumbKey) return null;
  const thumbId = entry.thumb;
  const cached = thumbUrls.get(thumbId);
  if (cached) return cached;
  if (inFlightThumbs.has(thumbId)) return inFlightThumbs.get(thumbId) ?? null;

  const task = (async () => {
    try {
      let row = await getFileBlob(thumbId);
      if (!row && download && downloadFn) {
        const cipher = await downloadEncryptedBlob(thumbId);
        row = { id: thumbId, bytes: cipher, onServer: true };
        await putFileBlob(row);
      }
      if (!row) return null;
      const plain = await decryptBytes(row.bytes, entry.thumbKey || "");
      const url = URL.createObjectURL(new Blob([plain], { type: "image/jpeg" }));
      thumbUrls.set(thumbId, url);
      emit("blob", { id: thumbId });
      return url;
    } catch (err) {
      console.log("[vrtti] thumbnail load failed:", thumbId, err);
      return null;
    } finally {
      inFlightThumbs.delete(thumbId);
    }
  })();
  inFlightThumbs.set(thumbId, task);
  return task;
}

/**
 * Capture a lightweight 400 px JPEG object URL from local archive video bytes.
 * @param {Uint8Array} bytes @param {string} type
 * @returns {Promise<string | null>}
 */
async function captureVideoThumbUrl(bytes, type) {
  const srcUrl = URL.createObjectURL(new Blob([bytes], { type }));
  try {
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.src = srcUrl;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("video thumb timeout")), 5000);
      video.onloadeddata = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
      video.onerror = () => {
        clearTimeout(timer);
        reject(new Error("video decode error"));
      };
    });
    const vw = video.videoWidth || 400;
    const vh = video.videoHeight || 400;
    const scale = Math.min(1, 400 / Math.max(vw, vh));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(vw * scale));
    canvas.height = Math.max(1, Math.round(vh * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.78));
    canvas.width = canvas.height = 0;
    return blob ? URL.createObjectURL(blob) : null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(srcUrl);
  }
}

/**
 * Download an encrypted blob via the configured sync downloader, deduplicating
 * concurrent requests for the same blob id.
 * @param {string} id
 * @returns {Promise<ArrayBuffer>}
 */
function downloadEncryptedBlob(id) {
  const existing = inFlightDownloads.get(id);
  if (existing) return existing;
  if (!downloadFn) return Promise.reject(new Error("sync downloader not configured"));
  const run = downloadFn;
  downloadProgress.set(id, 0);
  emit("progress", { id, kind: "download", value: 0 });
  const promise = run(id, (fraction) => {
    downloadProgress.set(id, fraction);
    emit("progress", { id, kind: "download", value: fraction });
  }).finally(() => {
    inFlightDownloads.delete(id);
    downloadProgress.delete(id);
    emit("progress", { id, kind: "download", value: null });
  });
  inFlightDownloads.set(id, promise);
  return promise;
}

/**
 * Resolve the sibling `<stem>/` directory name for a space-managed file record.
 * @param {BufferRecord | undefined} record
 */
function spaceStemOf(record) {
  if (!record?.file?.spaceManaged || !record.file.name) return null;
  const name = record.file.name;
  if (/\.md\.age$/i.test(name)) return name.slice(0, -7);
  if (/\.age$/i.test(name)) {
    const inner = name.slice(0, -4);
    const dot = inner.lastIndexOf(".");
    return dot > 0 ? inner.slice(0, dot) : inner;
  }
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * Resolve the disk FileHandle for an attachment in a desktop space folder or
 * local archive folder (used for reading and desktop tile context actions).
 * @param {BufferRecord | undefined} record
 * @param {LocalAttachment} entry
 * @returns {Promise<any | null>}
 */
export async function getSpaceAttachmentHandle(record, entry) {
  if (entry.localHandle) return entry.localHandle;
  if (!record?.file?.spaceManaged || !record.sync?.space || !spaceDirResolver) return null;
  const stem = spaceStemOf(record);
  if (!stem) return null;
  const dir = await spaceDirResolver(record.sync.space);
  if (!dir) return null;
  const encrypted = /\.age$/i.test(record.file.name);
  const fileName = encrypted ? entry.id : entry.diskName || entry.name;
  try {
    const sub = await dir.getDirectoryHandle(stem, { create: false });
    return await sub.getFileHandle(fileName, { create: false });
  } catch {
    return null;
  }
}

/**
 * Read decrypted plaintext bytes of one attachment from local archive disk,
 * desktop space folder `<stem>/`, IndexedDB `files`, or (when `download: true`)
 * by fetching `GET /api/files/{id}` from the sync server.
 * @param {BufferRecord | undefined} record
 * @param {LocalAttachment} entry
 * @param {{ download?: boolean }} [opts]
 * @returns {Promise<ArrayBuffer>}
 */
export async function readPlainAttachmentBytes(record, entry, { download = false } = {}) {
  if (entry.localHandle) {
    const { bytes } = await readFileBytes(entry.localHandle);
    knownLocalIds.add(entry.id);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  // 1. Desktop space folder `<stem>/` on disk.
  if (record?.file?.spaceManaged && record.sync?.space) {
    const diskHandle = await getSpaceAttachmentHandle(record, entry);
    if (diskHandle) {
      try {
        const { bytes } = await readFileBytes(diskHandle);
        knownLocalIds.add(entry.id);
        const encrypted = /\.age$/i.test(record.file.name);
        if (encrypted) {
          return await decryptBytes(bytes, entry.key);
        }
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      } catch {
        // Fall back to IndexedDB or server download if the disk file is not materialized yet.
      }
    }
  }

  // 2. IndexedDB `files` store.
  const row = await getFileBlob(entry.id);
  if (row) {
    knownLocalIds.add(entry.id);
    return decryptBytes(row.bytes, entry.key);
  }

  // 3. On-demand download from `GET /api/files/{id}`.
  if (!download || !downloadFn) {
    throw new Error("attachment not on this device");
  }
  const cipher = await downloadEncryptedBlob(entry.id);
  const plain = await decryptBytes(cipher, entry.key);

  // Desktop space folder: write directly into `<stem>/` and avoid keeping full
  // ciphertext in IndexedDB; phones and app-storage notes keep it in IndexedDB.
  let wroteToSpaceDisk = false;
  if (record?.file?.spaceManaged && record.sync?.space && spaceDirResolver) {
    try {
      const dir = await spaceDirResolver(record.sync.space);
      const stem = spaceStemOf(record);
      if (dir && stem) {
        const encrypted = /\.age$/i.test(record.file.name);
        const sub = await dirIn(dir, stem, { create: true });
        const diskName = encrypted ? entry.id : entry.diskName || entry.name;
        await writeFileBytes(await fileIn(sub, diskName), encrypted ? cipher : plain);
        entry.diskName = diskName;
        wroteToSpaceDisk = true;
      }
    } catch (err) {
      console.log("[vrtti] writing downloaded attachment to space folder failed:", entry.id, err);
    }
  }
  if (!wroteToSpaceDisk) {
    await putFileBlob({ id: entry.id, bytes: cipher, onServer: true });
  }
  knownLocalIds.add(entry.id);
  emit("blob", { id: entry.id });
  return plain;
}

/**
 * Get or create an in-memory Object URL for the full decrypted attachment.
 * @param {BufferRecord | undefined} record
 * @param {LocalAttachment} entry
 * @param {{ download?: boolean }} [opts]
 * @returns {Promise<string>}
 */
export async function ensureFullUrl(record, entry, { download = true } = {}) {
  const cached = fullUrls.get(entry.id);
  if (cached) return cached;
  const plain = await readPlainAttachmentBytes(record, entry, { download });
  const url = URL.createObjectURL(new Blob([plain], { type: entry.type || "application/octet-stream" }));
  fullUrls.set(entry.id, url);
  emit("blob", { id: entry.id });
  return url;
}

// ---- Desktop space-folder `<stem>/` materialization ------------------------

/**
 * Assign deterministic collision-safe `diskName`s for plain attachments inside `<stem>/`.
 * @param {AttachmentMeta[]} files
 * @param {boolean} encrypted
 */
export function assignDiskNames(files, encrypted) {
  const taken = new Set();
  for (const entry of files) {
    if (encrypted) {
      entry.diskName = entry.id;
    } else if (
      entry.diskName &&
      // When switching from folder-enc to folder-plain, replace the hex blob id
      // with a readable filename instead of keeping the encrypted diskName.
      (entry.diskName !== entry.id || entry.name === entry.id) &&
      !taken.has(entry.diskName.toLowerCase())
    ) {
      taken.add(entry.diskName.toLowerCase());
    } else {
      entry.diskName = pickDiskAttachmentName(entry.name, taken);
    }
  }
}

/**
 * Materialize a space-folder note's attachments into `<stem>/`, remove stale
 * files (or remove `<stem>/` when empty), and drop uploaded full ciphertext
 * from IndexedDB once written to disk. Thumbnails always stay in IndexedDB.
 *
 * @param {any} dir  Space folder directory handle.
 * @param {string} stem  Matching stem of `<stem>.md` or `<stem>.md.age`.
 * @param {AttachmentMeta[] | undefined} files
 * @param {{ encrypted: boolean, skipMissing?: boolean }} opts
 */
export async function syncSpaceAttachmentsDir(dir, stem, files, { encrypted, skipMissing = true }) {
  if (!dir || !stem) return;
  if (!Array.isArray(files) || files.length === 0) {
    await removeEntry(dir, stem, { recursive: true, ignoreMissing: true });
    return;
  }
  assignDiskNames(files, encrypted);
  const sub = await dirIn(dir, stem, { create: true });
  const existing = await listDirectory(sub).catch(() => []);
  const existingNames = new Set(existing.map((e) => e.name));
  const wantedNames = new Set(files.map((f) => f.diskName || (encrypted ? f.id : f.name)));

  for (const entry of files) {
    const targetName = entry.diskName || (encrypted ? entry.id : entry.name);
    if (existingNames.has(targetName)) {
      knownLocalIds.add(entry.id);
      // Drop uploaded full ciphertext from IDB now that disk holds the file.
      const row = await getFileBlob(entry.id);
      if (row?.onServer && !protectedBlobIds.has(entry.id)) {
        await deleteFileBlob(entry.id);
      }
      continue;
    }
    const row = await getFileBlob(entry.id);
    if (!row) {
      if (skipMissing) continue;
      throw new Error("missing attachment blob " + entry.id);
    }
    const bytesToWrite = encrypted ? row.bytes : await decryptBytes(row.bytes, entry.key);
    await writeFileBytes(await fileIn(sub, targetName), bytesToWrite);
    knownLocalIds.add(entry.id);
    if (row.onServer && !protectedBlobIds.has(entry.id)) {
      await deleteFileBlob(entry.id);
    }
  }

  for (const old of existing) {
    if (old.kind === "file" && !wantedNames.has(old.name)) {
      await removeEntry(sub, old.name, { recursive: false, ignoreMissing: true });
    }
  }
}

/**
 * Seal every attachment currently stored in a desktop space folder `<stem>/`
 * back into IndexedDB `files` before Trash, space move, or storage conversion
 * removes `<stem>/` from disk.
 *
 * @param {any} dir
 * @param {string} stem
 * @param {AttachmentMeta[] | undefined} files
 * @param {{ encrypted: boolean, onServer: boolean }} opts
 */
export async function sealSpaceAttachmentsToIdb(dir, stem, files, { encrypted, onServer }) {
  if (!dir || !stem || !Array.isArray(files) || files.length === 0) return;
  let sub;
  try {
    sub = await dir.getDirectoryHandle(stem, { create: false });
  } catch {
    return;
  }
  for (const entry of files) {
    if (await hasFileBlob(entry.id)) continue;
    const diskName = encrypted ? entry.id : entry.diskName || entry.name;
    try {
      const fh = await sub.getFileHandle(diskName, { create: false });
      const { bytes } = await readFileBytes(fh);
      const cipherBytes = encrypted
        ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        : (await encryptBytes(bytes, entry.key)).bytes;
      await putFileBlob({ id: entry.id, bytes: cipherBytes, onServer });
      knownLocalIds.add(entry.id);
    } catch {
      // File may not have been downloaded on this device yet; keep going.
    }
  }
}

// ---- Local archive folder pairing (`Open folder` <stem>.md + <stem>/) ------

/**
 * Scan a sibling `<stem>/` directory for a local folder note (`Open folder`)
 * so `#note-media` can render archived attachments without any synced record.
 * @param {string} bufferId
 * @param {any | null} siblingDir
 * @returns {Promise<LocalAttachment[]>}
 */
export async function loadLocalArchiveAttachments(bufferId, siblingDir) {
  if (!siblingDir) {
    localArchiveMap.delete(bufferId);
    return [];
  }
  try {
    const entries = await listDirectory(siblingDir);
    /** @type {LocalAttachment[]} */
    const list = [];
    for (const entry of entries) {
      if (entry.kind !== "file") continue;
      let size = 0;
      try {
        size = (await entry.handle.getFile()).size;
      } catch {
        // Ignore stat error on individual entry.
      }
      list.push({
        id: "local:" + bufferId + ":" + entry.name,
        key: "",
        name: entry.name,
        type: mimeFromName(entry.name),
        size,
        localHandle: entry.handle,
        localOnly: true,
      });
    }
    if (list.length > 0) localArchiveMap.set(bufferId, list);
    else localArchiveMap.delete(bufferId);
    emit("blob", { id: bufferId });
    return list;
  } catch {
    localArchiveMap.delete(bufferId);
    return [];
  }
}

/** @param {string} bufferId @returns {LocalAttachment[]} */
export function getLocalArchiveAttachments(bufferId) {
  return localArchiveMap.get(bufferId) ?? [];
}

/** @param {string} bufferId */
export function clearLocalArchiveAttachments(bufferId) {
  localArchiveMap.delete(bufferId);
}

// ---- Sync upload & background download orchestration -----------------------

/**
 * Ensure every blob referenced by `record.files` (thumbnails first, then full
 * files) is uploaded to `/api/tus` and marked `onServer: true`.
 * @param {BufferRecord} record
 */
export async function ensureNoteBlobsUploaded(record) {
  if (!Array.isArray(record.files) || record.files.length === 0) return;
  if (!uploadFn) throw new Error("tus uploader not configured");

  /** @type {{ id: string, isThumb: boolean, entry: AttachmentMeta }[]} */
  const queue = [];
  for (const entry of record.files) {
    if (isFileId(entry.thumb)) queue.push({ id: entry.thumb, isThumb: true, entry });
  }
  for (const entry of record.files) {
    if (isFileId(entry.id)) queue.push({ id: entry.id, isThumb: false, entry });
  }

  for (const item of queue) {
    await ensureSingleBlobUploaded(record, item.id, item.isThumb, item.entry);
  }
}

/**
 * @param {BufferRecord} record
 * @param {string} blobId
 * @param {boolean} isThumb
 * @param {AttachmentMeta} entry
 */
async function ensureSingleBlobUploaded(record, blobId, isThumb, entry) {
  const existing = inFlightUploads.get(blobId);
  if (existing) return existing;

  let row = await getFileBlob(blobId);
  if (!row && !isThumb && record.file?.spaceManaged && record.sync?.space && spaceDirResolver) {
    // Re-read from space folder disk if IDB copy was previously dropped.
    const dir = await spaceDirResolver(record.sync.space);
    const stem = spaceStemOf(record);
    if (dir && stem) {
      const encrypted = /\.age$/i.test(record.file.name);
      await sealSpaceAttachmentsToIdb(dir, stem, [entry], { encrypted, onServer: false });
      row = await getFileBlob(blobId);
    }
  }
  if (!row || row.onServer) return;

  const uploader = uploadFn;
  if (!uploader) throw new Error("tus uploader not configured");

  uploadProgress.set(blobId, 0);
  emit("progress", { id: blobId, kind: "upload", value: 0 });

  const task = uploader({
    id: blobId,
    bytes: row.bytes,
    tusUrl: row.tusUrl,
    onTusUrl: (tusUrl) => {
      void updateFileBlobMeta(blobId, { tusUrl });
    },
    onProgress: (fraction) => {
      uploadProgress.set(blobId, fraction);
      emit("progress", { id: blobId, kind: "upload", value: fraction });
    },
  })
    .then(async () => {
      await updateFileBlobMeta(blobId, { onServer: true, tusUrl: null });
      unprotectBlob(blobId);
      // Once uploaded, a space-folder note keeps the full file on disk and drops
      // its duplicate ciphertext from IndexedDB (400 px thumbnails stay in IDB).
      if (!isThumb && record.file?.spaceManaged && record.sync?.space && spaceDirResolver) {
        const dir = await spaceDirResolver(record.sync.space);
        const stem = spaceStemOf(record);
        if (dir && stem) {
          const encrypted = /\.age$/i.test(record.file.name);
          await syncSpaceAttachmentsDir(dir, stem, record.files, { encrypted });
        }
      }
    })
    .finally(() => {
      inFlightUploads.delete(blobId);
      uploadProgress.delete(blobId);
      emit("progress", { id: blobId, kind: "upload", value: null });
    });

  inFlightUploads.set(blobId, task);
  return task;
}

/**
 * Download missing 400 px thumbnails right away after pull, and download full
 * blobs when the device's `Download files` policy allows it. Runs quietly in
 * the background so pulls never block typing or UI rendering.
 * @param {BufferRecord[]} records
 */
export function schedulePulledDownloads(records) {
  if (!downloadFn || !records.length) return;
  void (async () => {
    for (const record of records) {
      if (!record.files?.length || record.trashedAt) continue;
      // 1. Always fetch missing 400 px thumbnails right away.
      for (const entry of record.files) {
        if (entry.thumb && entry.thumbKey && !(await hasFileBlob(entry.thumb))) {
          await ensureThumbUrl(entry, { download: true }).catch(() => {});
        }
      }
      // 2. Full blobs follow the per-device Download files setting.
      if (!shouldAutoDownloadFull()) continue;
      for (const entry of record.files) {
        if (await checkLocalAvailability(record, entry)) continue;
        try {
          await readPlainAttachmentBytes(record, entry, { download: true });
        } catch (err) {
          console.log("[vrtti] background attachment download deferred:", entry.id, err);
        }
      }
    }
  })();
}

/**
 * Delete unreferenced blobs from IndexedDB `files`. Keeps every blob named by
 * any local record (open tabs, space drawers, Recent, or 30-day Trash) and any
 * blob currently protected by an active upload or Undo window.
 * @param {Iterable<BufferRecord>} records
 * @returns {Promise<number>}
 */
export async function pruneOrphanBlobs(records) {
  /** @type {Set<string>} */
  const keep = new Set(protectedBlobIds);
  for (const id of inFlightUploads.keys()) keep.add(id);
  for (const id of inFlightDownloads.keys()) keep.add(id);
  for (const record of records) {
    if (!Array.isArray(record.files)) continue;
    for (const f of record.files) {
      if (isFileId(f.id)) keep.add(f.id);
      if (isFileId(f.thumb)) keep.add(f.thumb);
    }
  }
  const storedIds = await getAllFileBlobIds();
  const orphans = storedIds.filter((id) => !keep.has(id));
  if (orphans.length > 0) {
    await deleteFileBlobs(orphans);
    for (const id of orphans) {
      knownLocalIds.delete(id);
      const t = thumbUrls.get(id);
      if (t) {
        URL.revokeObjectURL(t);
        thumbUrls.delete(id);
      }
      const u = fullUrls.get(id);
      if (u) {
        URL.revokeObjectURL(u);
        fullUrls.delete(id);
      }
    }
  }
  return orphans.length;
}
