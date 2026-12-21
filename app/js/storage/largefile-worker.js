// @ts-check
// Web Worker large-file backend adapter (`editor/largefile.worker.js`).
// Used in browsers, on phones, for huge in-memory/synced notes, and as an
// automatic fallback inside older desktop shells that lack `bigfile_*` IPC.

/** @type {Worker | null} */
let worker = null;
let nextId = 1;
/** @type {Map<number, { resolve: (v: any) => void, reject: (e: any) => void }>} */
const pending = new Map();
/** @type {Map<string, (p: { loadedBytes: number, totalBytes: number }) => void>} */
const progressListeners = new Map();

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("../editor/largefile.worker.js", import.meta.url), {
    type: "module",
  });
  worker.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.event === "progress") {
      const fn = progressListeners.get(msg.openId);
      if (fn) fn({ loadedBytes: msg.loadedBytes, totalBytes: msg.totalBytes });
      return;
    }
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) {
      entry.resolve(msg.result);
    } else if (msg.code === "cancelled") {
      entry.reject(new DOMException("file load cancelled", "AbortError"));
    } else {
      entry.reject(new Error(msg.error || "largefile worker error"));
    }
  });
  worker.addEventListener("error", (err) => {
    const error = new Error(err.message || "largefile worker crashed");
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    worker = null;
  });
  return worker;
}

/** @param {object} payload */
function rpc(payload) {
  const w = ensureWorker();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage({ id, ...payload });
  });
}

export const workerLargeBackend = {
  kind: /** @type {const} */ ("worker"),

  /**
   * @param {File | Blob} file
   * @param {string} openId
   * @param {number} windowChars
   * @param {(p: { loadedBytes: number, totalBytes: number }) => void} onProgress
   */
  async openFile(file, openId, windowChars, onProgress) {
    progressListeners.set(openId, onProgress);
    try {
      return await rpc({ op: "openFile", file, openId, windowChars });
    } finally {
      progressListeners.delete(openId);
    }
  },

  /**
   * @param {string} text
   * @param {string} openId
   * @param {number} windowChars
   * @param {(p: { loadedBytes: number, totalBytes: number }) => void} onProgress
   */
  async openText(text, openId, windowChars, onProgress) {
    progressListeners.set(openId, onProgress);
    try {
      return await rpc({ op: "openText", text, openId, windowChars });
    } finally {
      progressListeners.delete(openId);
    }
  },

  /** @param {string} openId */
  async cancelOpen(openId) {
    progressListeners.delete(openId);
    if (!worker) return;
    await rpc({ op: "cancel", openId }).catch(() => {});
  },

  /**
   * @param {string} sessionId
   * @param {{ centerUtf16?: number, maxChars?: number, snapLine?: boolean, targetLine?: number, lexLang?: string }} opts
   */
  async window(sessionId, opts) {
    return rpc({ op: "window", sessionId, ...opts });
  },

  /**
   * @param {string} sessionId
   * @param {Array<{ from: number, to: number, insert: string }>} edits
   */
  async edit(sessionId, edits) {
    return rpc({ op: "edit", sessionId, edits });
  },

  /** @param {string} sessionId @param {number} [maxChars] @param {string} [lexLang] */
  async undo(sessionId, maxChars, lexLang) {
    return rpc({ op: "undo", sessionId, maxChars, lexLang });
  },

  /** @param {string} sessionId @param {number} [maxChars] @param {string} [lexLang] */
  async redo(sessionId, maxChars, lexLang) {
    return rpc({ op: "redo", sessionId, maxChars, lexLang });
  },

  /**
   * @param {string} sessionId
   * @param {{ query: string, matchCase: boolean, fromUtf16: number, direction: number, windowStart: number, windowEnd: number }} opts
   */
  async search(sessionId, opts) {
    return rpc({ op: "search", sessionId, ...opts });
  },

  /**
   * @param {string} sessionId
   * @param {{ query: string, replacement: string, matchCase: boolean, centerUtf16: number, maxChars?: number, lexLang?: string }} opts
   */
  async replaceAll(sessionId, opts) {
    return rpc({ op: "replaceAll", sessionId, ...opts });
  },

  /**
   * @param {string} sessionId
   * @param {{ lang: string, formatId: string, cursorUtf16?: number, maxChars?: number }} opts
   * @param {(p: { loadedBytes: number, totalBytes: number }) => void} onProgress
   */
  async format(sessionId, opts, onProgress) {
    progressListeners.set(opts.formatId, onProgress);
    try {
      return await rpc({ op: "format", sessionId, ...opts });
    } finally {
      progressListeners.delete(opts.formatId);
    }
  },

  /**
   * Stream UTF-8 chunks out of the worker into a browser FSA writable stream
   * so saving a 55 MB file never concatenates a giant flat JS string.
   * @param {string} sessionId
   * @param {any} handle FileSystemFileHandle
   */
  async saveToHandle(sessionId, handle) {
    const writable = await handle.createWritable();
    let totalBytes = 0;
    try {
      let nextPiece = 0;
      while (true) {
        const chunk = await rpc({ op: "exportChunk", sessionId, startPiece: nextPiece });
        if (chunk.bytes && chunk.bytes.byteLength > 0) {
          await writable.write(chunk.bytes);
          totalBytes += chunk.bytes.byteLength;
        }
        if (chunk.done) break;
        nextPiece = chunk.nextPiece;
      }
      await writable.close();
      await rpc({ op: "markSaved", sessionId });
    } catch (err) {
      try {
        await writable.abort?.();
      } catch {
        // Ignore abort cleanup failures.
      }
      throw err;
    }
    const stat = await handle.getFile();
    return { mtime: stat.lastModified, totalBytes };
  },

  /** @param {string} sessionId @returns {Promise<string>} */
  async exportText(sessionId) {
    return rpc({ op: "exportText", sessionId });
  },

  /** @param {string} sessionId */
  async markSaved(sessionId) {
    await rpc({ op: "markSaved", sessionId });
  },

  /** @param {string} sessionId @param {number} fromUtf16 @param {number} toUtf16 */
  async readRange(sessionId, fromUtf16, toUtf16) {
    return rpc({ op: "readRange", sessionId, fromUtf16, toUtf16 });
  },

  /** @param {string} sessionId */
  async close(sessionId) {
    if (!worker) return;
    await rpc({ op: "close", sessionId }).catch(() => {});
  },
};
