// @ts-check
// Native Rust large-file backend adapter (`src-tauri/src/bigfile.rs`).
// Keeps 50+ MB files in Rust's piece table and exchanges only small viewport
// windows, tiny edit deltas, and throttled progress notifications over IPC.

import { hasNativeLargeFormat } from "../model/capabilities.js";
import { fromDiskError } from "./native.js";

/** @type {Map<string, (p: { loadedBytes: number, totalBytes: number }) => void>} */
const progressListeners = new Map();

/**
 * Called by `ui/desktop.js` when the shell pushes a `bigfile.progress` event.
 * @param {{ openId?: string, loadedBytes?: number, totalBytes?: number }} payload
 */
export function onNativeLargeProgress(payload) {
  if (!payload || typeof payload.openId !== "string") return;
  const fn = progressListeners.get(payload.openId);
  if (fn) {
    fn({
      loadedBytes: Number(payload.loadedBytes ?? 0),
      totalBytes: Number(payload.totalBytes ?? 0),
    });
  }
}

/** @param {string} command @param {object} args */
async function call(command, args) {
  const core = /** @type {any} */ (window).__TAURI__?.core;
  if (!core) throw new Error("no shell IPC");
  try {
    return await core.invoke(command, args);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "cancelled") {
      const abort = new DOMException("file load cancelled", "AbortError");
      throw abort;
    }
    throw fromDiskError(err);
  }
}

export const nativeLargeBackend = {
  kind: /** @type {const} */ ("native"),

  /**
   * @param {{ root: string, path: string }} handle
   * @param {string} openId
   * @param {number} windowChars
   * @param {(p: { loadedBytes: number, totalBytes: number }) => void} onProgress
   */
  async openFile(handle, openId, windowChars, onProgress) {
    progressListeners.set(openId, onProgress);
    try {
      return await call("bigfile_open", {
        root: handle.root,
        path: handle.path,
        openId,
        windowChars,
      });
    } finally {
      progressListeners.delete(openId);
    }
  },

  /** @param {string} openId */
  async cancelOpen(openId) {
    progressListeners.delete(openId);
    await call("bigfile_cancel", { openId }).catch(() => {});
  },

  /**
   * @param {string} sessionId
   * @param {{ centerUtf16?: number, maxChars?: number, snapLine?: boolean, targetLine?: number, lexLang?: string }} opts
   */
  async window(sessionId, opts) {
    /** @type {Record<string, any>} */
    const args = {
      sessionId,
      centerUtf16: opts.centerUtf16 ?? 0,
      maxChars: opts.maxChars,
      snapLine: opts.snapLine,
      targetLine: opts.targetLine,
    };
    if (hasNativeLargeFormat && opts.lexLang) args.lexLang = opts.lexLang;
    return call("bigfile_window", args);
  },

  /**
   * @param {string} sessionId
   * @param {Array<{ from: number, to: number, insert: string }>} edits
   */
  async edit(sessionId, edits) {
    return call("bigfile_edit", { sessionId, edits });
  },

  /** @param {string} sessionId @param {number} [maxChars] @param {string} [lexLang] */
  async undo(sessionId, maxChars, lexLang) {
    /** @type {Record<string, any>} */
    const args = { sessionId, maxChars };
    if (hasNativeLargeFormat && lexLang) args.lexLang = lexLang;
    return call("bigfile_undo", args);
  },

  /** @param {string} sessionId @param {number} [maxChars] @param {string} [lexLang] */
  async redo(sessionId, maxChars, lexLang) {
    /** @type {Record<string, any>} */
    const args = { sessionId, maxChars };
    if (hasNativeLargeFormat && lexLang) args.lexLang = lexLang;
    return call("bigfile_redo", args);
  },

  /**
   * @param {string} sessionId
   * @param {{ query: string, matchCase: boolean, fromUtf16: number, direction: number, windowStart: number, windowEnd: number }} opts
   */
  async search(sessionId, opts) {
    return call("bigfile_search", { sessionId, ...opts });
  },

  /**
   * @param {string} sessionId
   * @param {{ query: string, replacement: string, matchCase: boolean, centerUtf16: number, maxChars?: number, lexLang?: string }} opts
   */
  async replaceAll(sessionId, opts) {
    /** @type {Record<string, any>} */
    const args = {
      sessionId,
      query: opts.query,
      replacement: opts.replacement,
      matchCase: opts.matchCase,
      centerUtf16: opts.centerUtf16,
      maxChars: opts.maxChars,
    };
    if (hasNativeLargeFormat && opts.lexLang) args.lexLang = opts.lexLang;
    return call("bigfile_replace_all", args);
  },

  /**
   * @param {string} sessionId
   * @param {{ lang: string, formatId: string, cursorUtf16?: number, maxChars?: number }} opts
   * @param {(p: { loadedBytes: number, totalBytes: number }) => void} onProgress
   */
  async format(sessionId, opts, onProgress) {
    if (!hasNativeLargeFormat) {
      const err = new Error("Update desktop app to format large files");
      /** @type {any} */ (err).code = "unsupported";
      throw err;
    }
    progressListeners.set(opts.formatId, onProgress);
    try {
      return await call("bigfile_format", {
        sessionId,
        lang: opts.lang,
        formatId: opts.formatId,
        cursorUtf16: opts.cursorUtf16 ?? 0,
        maxChars: opts.maxChars,
      });
    } finally {
      progressListeners.delete(opts.formatId);
    }
  },

  /**
   * Atomic streaming save directly from Rust's piece table.
   * @param {string} sessionId
   * @param {number | undefined} expectedMtime
   */
  async saveNative(sessionId, expectedMtime) {
    const args =
      expectedMtime === undefined ? { sessionId } : { sessionId, expectedMtime };
    return call("bigfile_save", args);
  },

  /** @param {string} sessionId @param {number} fromUtf16 @param {number} toUtf16 */
  async readRange(sessionId, fromUtf16, toUtf16) {
    return call("bigfile_read_range", { sessionId, fromUtf16, toUtf16 });
  },

  /** @param {string} sessionId */
  async close(sessionId) {
    await call("bigfile_close", { sessionId }).catch(() => {});
  },
};
