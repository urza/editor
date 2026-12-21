// @ts-check
// Large-file policy and session manager.
//
// Coordinates two backends behind one uniform session API:
//  - Desktop native shell (`hasNativeLargeFiles`): Rust piece table in
//    `src-tauri/src/bigfile.rs` (zero large IPC transfers, multi-threaded
//    streaming load + search + atomic streaming save).
//  - Browser and phone: off-main-thread JS piece table in
//    `editor/largefile.worker.js` with smaller mobile windows and an optional
//    read-only-by-default compromise above 4 MB on phones so mobile tabs never
//    freeze or OOM.

import { hasNativeLargeFiles } from "../model/capabilities.js";
import { ensurePermission, lastModified } from "../storage/fsa.js";
import { isNativeHandle } from "../storage/native.js";
import { nativeLargeBackend } from "../storage/largefile-native.js";
import { workerLargeBackend } from "../storage/largefile-worker.js";
import { phoneMode } from "../ui/shell.js";

// Disk files at or above these byte thresholds bypass full-file reads and
// stream directly into a large-file session with a non-blocking progress bar.
export const LARGE_DISK_DESKTOP_BYTES = 4 * 1024 * 1024;
export const LARGE_DISK_PHONE_BYTES = 1 * 1024 * 1024;

// In-memory / scratch / synced notes above these sizes also open windowed.
export const LARGE_TEXT_DESKTOP_CHARS = 8 * 1024 * 1024;
export const LARGE_TEXT_PHONE_CHARS = 1 * 1024 * 1024;

// Any single line longer than this forces windowed mode even on smaller files
// (for example a 500 KB minified JSON blob), avoiding CodeMirror's BigScaler
// overflow and multi-second line-wrapping stalls.
export const LONG_LINE_DESKTOP_CHARS = 64 * 1024;
export const LONG_LINE_PHONE_CHARS = 16 * 1024;

// Phone compromise: notes above 4 MB open read-only by default on phone with
// one-tap Edit + manual Save so opening a 55 MB note never pops the keyboard
// or rewrites 55 MB to IndexedDB on an accidental tap.
export const PHONE_READONLY_BYTES = 4 * 1024 * 1024;

// Phone format cap: keep large-file formatting safe inside mobile tab RAM.
export const PHONE_FORMAT_MAX_BYTES = 16 * 1024 * 1024;

// Idle autosave debounce for large files on desktop (ms). Longer than the
// 300 ms small-note debounce so typing does not rewrite 55 MB on every pause.
export const LARGE_SAVE_DELAY_MS = 2500;

/** @param {number} bytes @param {boolean} [isPhone] */
export function isLargeDiskSize(bytes, isPhone = phoneMode()) {
  if (!Number.isFinite(bytes) || bytes <= 0) return false;
  return bytes >= (isPhone ? LARGE_DISK_PHONE_BYTES : LARGE_DISK_DESKTOP_BYTES);
}

/**
 * Fast O(N) check without splitting `text`: returns true when `text` exceeds
 * the total size limit OR contains any single line longer than the platform's
 * long-line limit.
 * @param {string} text
 * @param {boolean} [isPhone]
 */
export function isLargeText(text, isPhone = phoneMode()) {
  if (!text) return false;
  const maxTotal = isPhone ? LARGE_TEXT_PHONE_CHARS : LARGE_TEXT_DESKTOP_CHARS;
  if (text.length >= maxTotal) return true;
  const maxLine = isPhone ? LONG_LINE_PHONE_CHARS : LONG_LINE_DESKTOP_CHARS;
  if (text.length <= maxLine) return false;
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl < 0 ? text.length : nl;
    if (end - pos > maxLine) return true;
    if (nl < 0) break;
    pos = nl + 1;
  }
  return false;
}

/** Pick a responsive CM6 viewport window size for this platform and line shape. */
export function windowCharsFor(isLongLine, isPhone = phoneMode()) {
  if (isPhone) return isLongLine ? 20 * 1024 : 32 * 1024;
  return isLongLine ? 36 * 1024 : 96 * 1024;
}

/** Human-readable byte formatter (e.g. "54.3 MB"). @param {number} bytes */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

/**
 * @typedef {Object} WindowSlice
 * @property {string} text
 * @property {number} windowStart
 * @property {number} windowEnd
 * @property {number} startLine
 * @property {number} startCol
 * @property {number} totalUtf16
 * @property {number} totalLines
 * @property {number} totalBytes
 * @property {number} maxLineUtf16
 * @property {boolean} dirty
 * @property {boolean} canUndo
 * @property {boolean} canRedo
 * @property {boolean} isLongLine
 * @property {number} [startLexState]
 */

/**
 * @typedef {Object} LargeSession
 * @property {string} id                 Buffer id in the doc store.
 * @property {string} name               Display filename or title.
 * @property {'loading' | 'ready' | 'error' | 'cancelled'} status
 * @property {'native' | 'worker'} backendKind
 * @property {string | null} sessionId   Backend session handle once ready.
 * @property {string} openId             In-flight load cancellation token.
 * @property {number} loadedBytes
 * @property {number} totalBytes
 * @property {number} totalUtf16
 * @property {number} totalLines
 * @property {number} maxLineUtf16
 * @property {number} mtime
 * @property {boolean} dirty
 * @property {boolean} canUndo
 * @property {boolean} canRedo
 * @property {boolean} readOnly          True on phone above PHONE_READONLY_BYTES until user taps Edit.
 * @property {boolean} manualSaveOnly    True on phone editing > PHONE_READONLY_BYTES.
 * @property {boolean} externalConflict  Set when file changed on disk while dirty.
 * @property {string | null} errorMessage
 * @property {string} lang               Active syntax/format language id for viewport highlighting.
 * @property {boolean} formatting        True while streaming format runs on a background thread.
 * @property {string | null} formatId    Cancellation token for an active format run.
 * @property {number} formatDoneBytes
 * @property {number} formatTotalBytes
 * @property {any} handle                Native or FSA file handle, or null for scratch/synced notes.
 * @property {WindowSlice | null} window Current active window slice.
 * @property {number} cursorUtf16        Global cursor offset for restoring across tab switches.
 * @property {number} anchorUtf16        Global selection anchor offset.
 * @property {number} scrollTop          Last scroller offset inside the active window.
 * @property {boolean} saving
 * @property {ReturnType<typeof setTimeout> | null} saveTimer
 * @property {Promise<void> | null} editChain Serializes delta edits so Rust/Worker stay ordered with CM6.
 * @property {{ query: string, matchCase: boolean, totalMatches: number, capped: boolean, activeIndex: number | null, activeMatch: { from: number, to: number } | null, windowMatches: Array<{ from: number, to: number }> }} search
 */

export function createLargeFileManager() {
  /** @type {Map<string, LargeSession>} */
  const sessions = new Map();
  const events = new EventTarget();

  /** @param {string} type @param {object} detail */
  function emit(type, detail) {
    events.dispatchEvent(new CustomEvent(type, { detail }));
  }

  /** @param {LargeSession} s */
  function backendOf(s) {
    return s.backendKind === "native" ? nativeLargeBackend : workerLargeBackend;
  }

  /**
   * @param {string} id
   * @param {string} name
   * @param {'native' | 'worker'} backendKind
   * @param {any} handle
   * @param {number} totalBytes
   * @returns {LargeSession}
   */
  function makeSession(id, name, backendKind, handle, totalBytes) {
    const isPhone = phoneMode();
    const readOnly = isPhone && totalBytes >= PHONE_READONLY_BYTES;
    return {
      id,
      name,
      status: "loading",
      backendKind,
      sessionId: null,
      openId: crypto.randomUUID(),
      loadedBytes: 0,
      totalBytes,
      totalUtf16: 0,
      totalLines: 1,
      maxLineUtf16: 0,
      mtime: 0,
      dirty: false,
      canUndo: false,
      canRedo: false,
      readOnly,
      manualSaveOnly: readOnly,
      externalConflict: false,
      errorMessage: null,
      lang: "plain",
      formatting: false,
      formatId: null,
      formatDoneBytes: 0,
      formatTotalBytes: 0,
      handle,
      window: null,
      cursorUtf16: 0,
      anchorUtf16: 0,
      scrollTop: 0,
      saving: false,
      saveTimer: null,
      editChain: Promise.resolve(),
      search: {
        query: "",
        matchCase: false,
        totalMatches: 0,
        capped: false,
        activeIndex: null,
        activeMatch: null,
        windowMatches: [],
      },
    };
  }

  /**
   * Open a disk file into a large-file session asynchronously with progress.
   * Uses the native Rust backend inside the desktop shell, or the Web Worker
   * streaming `File` backend in browsers / phones / older shells.
   * @param {{ id: string, name: string, handle: any, size: number, mtime?: number }} opts
   * @returns {LargeSession}
   */
  function openDiskFile({ id, name, handle, size, mtime = 0 }) {
    close(id);
    const useNative = Boolean(hasNativeLargeFiles && isNativeHandle(handle));
    const session = makeSession(id, name, useNative ? "native" : "worker", handle, size);
    session.mtime = mtime;
    sessions.set(id, session);
    emit("change", { id, session });

    const initialChars = windowCharsFor(false);
    const onProgress = ({ loadedBytes, totalBytes }) => {
      if (sessions.get(id) !== session || session.status !== "loading") return;
      session.loadedBytes = loadedBytes;
      if (totalBytes > 0) session.totalBytes = totalBytes;
      emit("progress", { id, session });
    };

    const runOpen = async () => {
      let opened;
      if (useNative) {
        opened = await nativeLargeBackend.openFile(handle, session.openId, initialChars, onProgress);
      } else {
        const file = await handle.getFile();
        if (sessions.get(id) !== session) return;
        session.totalBytes = file.size;
        if (isNativeHandle(handle)) {
          // Older desktop shell without `bigfile_*`: fall back via raw bytes.
          const buf = await file.arrayBuffer();
          const blob = new Blob([buf]);
          opened = await workerLargeBackend.openFile(blob, session.openId, initialChars, onProgress);
        } else {
          opened = await workerLargeBackend.openFile(file, session.openId, initialChars, onProgress);
        }
      }
      if (sessions.get(id) !== session || session.status === "cancelled") {
        if (opened?.sessionId) await backendOf(session).close(opened.sessionId);
        return;
      }
      finishOpen(session, opened);
    };

    runOpen().catch((err) => failOpen(id, session, err));
    return session;
  }

  /**
   * Open an already-in-memory large string (scratch note, synced note, or
   * decrypted `.age` note with a giant line) into the Web Worker backend.
   * @param {{ id: string, name: string, text: string, handle?: any, mtime?: number }} opts
   * @returns {LargeSession}
   */
  function openMemoryText({ id, name, text, handle = null, mtime = 0 }) {
    close(id);
    const session = makeSession(id, name, "worker", handle, text.length);
    session.mtime = mtime;
    sessions.set(id, session);
    emit("change", { id, session });

    const initialChars = windowCharsFor(false);
    const onProgress = ({ loadedBytes, totalBytes }) => {
      if (sessions.get(id) !== session || session.status !== "loading") return;
      session.loadedBytes = loadedBytes;
      if (totalBytes > 0) session.totalBytes = totalBytes;
      emit("progress", { id, session });
    };

    workerLargeBackend
      .openText(text, session.openId, initialChars, onProgress)
      .then(async (opened) => {
        if (sessions.get(id) !== session || session.status === "cancelled") {
          if (opened?.sessionId) await workerLargeBackend.close(opened.sessionId);
          return;
        }
        finishOpen(session, opened);
      })
      .catch((err) => failOpen(id, session, err));

    return session;
  }

  /**
   * Stream a browser `File` or `Blob` without a FileSystemFileHandle (for
   * example a plain-text file dropped in Firefox or Safari) into the Web Worker
   * backend so large drops never block the main thread via `file.text()`.
   * @param {{ id: string, name: string, blob: Blob }} opts
   * @returns {LargeSession}
   */
  function openBlob({ id, name, blob }) {
    close(id);
    const session = makeSession(id, name, "worker", null, blob.size);
    sessions.set(id, session);
    emit("change", { id, session });

    const initialChars = windowCharsFor(false);
    const onProgress = ({ loadedBytes, totalBytes }) => {
      if (sessions.get(id) !== session || session.status !== "loading") return;
      session.loadedBytes = loadedBytes;
      if (totalBytes > 0) session.totalBytes = totalBytes;
      emit("progress", { id, session });
    };

    workerLargeBackend
      .openFile(blob, session.openId, initialChars, onProgress)
      .then(async (opened) => {
        if (sessions.get(id) !== session || session.status === "cancelled") {
          if (opened?.sessionId) await workerLargeBackend.close(opened.sessionId);
          return;
        }
        finishOpen(session, opened);
      })
      .catch((err) => failOpen(id, session, err));

    return session;
  }

  /** @param {LargeSession} session @param {any} opened */
  function finishOpen(session, opened) {
    session.sessionId = opened.sessionId;
    session.totalBytes = opened.totalBytes;
    session.totalUtf16 = opened.totalUtf16;
    session.totalLines = opened.totalLines;
    session.maxLineUtf16 = opened.maxLineUtf16;
    session.mtime = opened.mtime || session.mtime;
    session.loadedBytes = opened.totalBytes;
    session.window = opened.window;
    session.dirty = Boolean(opened.window?.dirty);
    session.canUndo = Boolean(opened.window?.canUndo);
    session.canRedo = Boolean(opened.window?.canRedo);
    session.externalConflict = false;
    session.status = "ready";
    // Re-evaluate phone read-only compromise with exact measured size.
    if (phoneMode() && session.totalBytes >= PHONE_READONLY_BYTES) {
      session.readOnly = true;
      session.manualSaveOnly = true;
    }
    emit("ready", { id: session.id, session });
    emit("change", { id: session.id, session });
  }

  /** @param {string} id @param {LargeSession} session @param {any} err */
  function failOpen(id, session, err) {
    if (sessions.get(id) !== session) return;
    if (err && err.name === "AbortError") {
      session.status = "cancelled";
      sessions.delete(id);
      emit("cancelled", { id, session });
      emit("change", { id, session });
      return;
    }
    console.log("[vrtti] largefile open failed", session.name, err);
    session.status = "error";
    session.errorMessage = err instanceof Error ? err.message : String(err);
    emit("error", { id, session, err });
    emit("change", { id, session });
  }

  /** @param {string} id */
  async function cancel(id) {
    const s = sessions.get(id);
    if (!s || s.status !== "loading") return false;
    s.status = "cancelled";
    sessions.delete(id);
    await backendOf(s).cancelOpen(s.openId);
    emit("cancelled", { id, session: s });
    emit("change", { id, session: s });
    return true;
  }

  /** @param {string} id */
  function close(id) {
    const s = sessions.get(id);
    if (!s) return;
    if (s.saveTimer !== null) {
      clearTimeout(s.saveTimer);
      s.saveTimer = null;
    }
    sessions.delete(id);
    if (s.status === "loading") {
      void backendOf(s).cancelOpen(s.openId);
    } else {
      if (s.formatting && s.formatId) {
        void backendOf(s).cancelOpen(s.formatId);
      }
      if (s.sessionId) {
        void backendOf(s).close(s.sessionId);
      }
    }
    emit("close", { id });
  }

  /**
   * Fetch a new viewport window from the backend and update `session.window`.
   * @param {string} id
   * @param {{ centerUtf16?: number, maxChars?: number, snapLine?: boolean, targetLine?: number, lexLang?: string }} opts
   */
  async function fetchWindow(id, opts) {
    const s = sessions.get(id);
    if (!s || s.status !== "ready" || !s.sessionId || s.formatting) return null;
    // Wait for any in-flight delta edits so the window never reflects stale text.
    await s.editChain;
    const isLong = Boolean(s.window?.isLongLine);
    const maxChars = opts.maxChars ?? windowCharsFor(isLong);
    const lexLang = opts.lexLang ?? s.lang;
    const win = await backendOf(s).window(s.sessionId, { ...opts, maxChars, lexLang });
    if (sessions.get(id) !== s) return null;
    s.window = win;
    s.totalUtf16 = win.totalUtf16;
    s.totalLines = win.totalLines;
    s.totalBytes = win.totalBytes;
    s.maxLineUtf16 = win.maxLineUtf16;
    s.dirty = win.dirty;
    s.canUndo = win.canUndo;
    s.canRedo = win.canRedo;
    return win;
  }

  /**
   * Apply CodeMirror delta edits to the backing piece table (serialized per session).
   * @param {string} id
   * @param {Array<{ from: number, to: number, insert: string }>} edits
   */
  function applyEdits(id, edits) {
    const s = sessions.get(id);
    if (!s || s.status !== "ready" || !s.sessionId || !edits.length) return Promise.resolve(null);
    const prev = s.editChain ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        if (sessions.get(id) !== s || !s.sessionId) return null;
        const res = await backendOf(s).edit(s.sessionId, edits);
        if (sessions.get(id) !== s) return null;
        s.totalUtf16 = res.totalUtf16;
        s.totalLines = res.totalLines;
        s.totalBytes = res.totalBytes;
        s.dirty = res.dirty;
        s.canUndo = res.canUndo;
        s.canRedo = res.canRedo;
        emit("edit", { id, session: s });
        return res;
      });
    s.editChain = next.then(() => {});
    return next;
  }

  /** @param {string} id */
  async function undo(id) {
    const s = sessions.get(id);
    if (!s || s.status !== "ready" || !s.sessionId || s.formatting) return null;
    await s.editChain;
    const isLong = Boolean(s.window?.isLongLine);
    const res = await backendOf(s).undo(s.sessionId, windowCharsFor(isLong), s.lang);
    if (sessions.get(id) !== s || !res?.ok) return res;
    if (res.window) {
      s.window = res.window;
      s.maxLineUtf16 = res.window.maxLineUtf16;
    }
    s.totalUtf16 = res.totalUtf16;
    s.totalLines = res.totalLines;
    s.totalBytes = res.totalBytes;
    s.dirty = res.dirty;
    s.canUndo = res.canUndo;
    s.canRedo = res.canRedo;
    s.cursorUtf16 = res.cursorUtf16;
    s.anchorUtf16 = res.cursorUtf16;
    emit("edit", { id, session: s });
    return res;
  }

  /** @param {string} id */
  async function redo(id) {
    const s = sessions.get(id);
    if (!s || s.status !== "ready" || !s.sessionId || s.formatting) return null;
    await s.editChain;
    const isLong = Boolean(s.window?.isLongLine);
    const res = await backendOf(s).redo(s.sessionId, windowCharsFor(isLong), s.lang);
    if (sessions.get(id) !== s || !res?.ok) return res;
    if (res.window) {
      s.window = res.window;
      s.maxLineUtf16 = res.window.maxLineUtf16;
    }
    s.totalUtf16 = res.totalUtf16;
    s.totalLines = res.totalLines;
    s.totalBytes = res.totalBytes;
    s.dirty = res.dirty;
    s.canUndo = res.canUndo;
    s.canRedo = res.canRedo;
    s.cursorUtf16 = res.cursorUtf16;
    s.anchorUtf16 = res.cursorUtf16;
    emit("edit", { id, session: s });
    return res;
  }

  /**
   * @param {string} id
   * @param {{ query: string, matchCase: boolean, fromUtf16: number, direction: number }} opts
   */
  async function search(id, opts) {
    const s = sessions.get(id);
    if (!s || s.status !== "ready" || !s.sessionId) return null;
    await s.editChain;
    const winStart = s.window?.windowStart ?? 0;
    const winEnd = s.window?.windowEnd ?? 0;
    const res = await backendOf(s).search(s.sessionId, {
      ...opts,
      windowStart: winStart,
      windowEnd: winEnd,
    });
    if (sessions.get(id) !== s || res.cancelled) return res;
    s.search = {
      query: res.query,
      matchCase: opts.matchCase,
      totalMatches: res.totalMatches,
      capped: res.capped,
      activeIndex: res.activeIndex,
      activeMatch: res.activeMatch,
      windowMatches: res.windowMatches || [],
    };
    return res;
  }

  /**
   * @param {string} id
   * @param {{ query: string, replacement: string, matchCase: boolean, centerUtf16: number }} opts
   */
  async function replaceAll(id, opts) {
    const s = sessions.get(id);
    if (!s || s.status !== "ready" || !s.sessionId || s.formatting) return null;
    await s.editChain;
    const isLong = Boolean(s.window?.isLongLine);
    const res = await backendOf(s).replaceAll(s.sessionId, {
      ...opts,
      maxChars: windowCharsFor(isLong),
      lexLang: s.lang,
    });
    if (sessions.get(id) !== s) return null;
    if (res.window) s.window = res.window;
    s.totalUtf16 = res.totalUtf16;
    s.totalLines = res.totalLines;
    s.totalBytes = res.totalBytes;
    s.dirty = res.dirty;
    s.canUndo = res.canUndo;
    s.canRedo = res.canRedo;
    emit("edit", { id, session: s });
    return res;
  }

  /**
   * Stream-format a large file off the main thread with progress and cancel.
   * @param {string} id
   * @param {{ lang: string, cursorUtf16?: number }} opts
   */
  async function format(id, opts) {
    const s = sessions.get(id);
    if (!s || s.status !== "ready" || !s.sessionId) return { ok: false, reason: "not-ready" };
    if (s.readOnly) return { ok: false, reason: "readonly" };
    if (s.formatting) return { ok: false, reason: "busy" };
    if (phoneMode() && s.totalBytes > PHONE_FORMAT_MAX_BYTES) {
      return { ok: false, reason: "phone-too-large" };
    }

    await s.editChain;
    if (sessions.get(id) !== s || s.status !== "ready" || !s.sessionId) {
      return { ok: false, reason: "not-ready" };
    }

    const formatId = crypto.randomUUID();
    s.lang = opts.lang;
    s.formatting = true;
    s.formatId = formatId;
    s.formatDoneBytes = 0;
    s.formatTotalBytes = s.totalBytes;
    emit("progress", { id, session: s });

    const onProgress = ({ loadedBytes, totalBytes }) => {
      if (sessions.get(id) !== s || !s.formatting || s.formatId !== formatId) return;
      s.formatDoneBytes = loadedBytes;
      if (totalBytes > 0) s.formatTotalBytes = totalBytes;
      emit("progress", { id, session: s });
    };

    try {
      const res = await backendOf(s).format(
        s.sessionId,
        {
          lang: opts.lang,
          formatId,
          cursorUtf16: opts.cursorUtf16 ?? s.cursorUtf16,
          // Request normal multi-line window size so a formatted 1-line JSON
          // opens straight into a spacious multi-line window.
          maxChars: windowCharsFor(false),
        },
        onProgress
      );
      if (sessions.get(id) !== s) return { ok: false, reason: "closed" };
      const prevUtf16 = s.totalUtf16;
      s.formatting = false;
      s.formatId = null;
      if (res.window) s.window = res.window;
      s.totalUtf16 = res.totalUtf16;
      s.totalLines = res.totalLines;
      s.totalBytes = res.totalBytes;
      s.maxLineUtf16 = res.maxLineUtf16 ?? res.window?.maxLineUtf16 ?? s.maxLineUtf16;
      s.dirty = res.dirty;
      s.canUndo = res.canUndo;
      s.canRedo = res.canRedo;
      if (res.changed && res.window) {
        const nextPos = Math.max(
          res.window.windowStart,
          Math.min(
            prevUtf16 > 0 ? Math.round((s.cursorUtf16 / prevUtf16) * res.totalUtf16) : 0,
            res.window.windowEnd
          )
        );
        s.cursorUtf16 = nextPos;
        s.anchorUtf16 = nextPos;
      }
      emit("progress", { id, session: s });
      if (res.changed) emit("edit", { id, session: s });
      return { ok: true, changed: Boolean(res.changed), window: res.window };
    } catch (err) {
      if (sessions.get(id) !== s) return { ok: false, reason: "closed" };
      s.formatting = false;
      s.formatId = null;
      emit("progress", { id, session: s });
      if (err && /** @type {any} */ (err).name === "AbortError") {
        return { ok: false, reason: "cancelled" };
      }
      if (err && /** @type {any} */ (err).code === "unsupported") {
        return { ok: false, reason: "unsupported", message: /** @type {Error} */ (err).message };
      }
      console.log("[vrtti] largefile format failed", s.name, err);
      return {
        ok: false,
        reason: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** @param {string} id */
  async function cancelFormat(id) {
    const s = sessions.get(id);
    if (!s || !s.formatting || !s.formatId) return false;
    await backendOf(s).cancelOpen(s.formatId);
    return true;
  }

  /** @param {string} id @param {string} lang */
  function setLang(id, lang) {
    const s = sessions.get(id);
    if (!s) return;
    s.lang = lang || "plain";
  }

  /**
   * Save a dirty large-file session to disk (or via `saveMemory` callback for
   * scratch/in-memory notes).
   * @param {string} id
   * @param {{ expectedMtime?: number, force?: boolean, saveMemory?: (text: string) => Promise<void> }} [opts]
   */
  async function save(id, opts = {}) {
    const s = sessions.get(id);
    if (!s || s.status !== "ready" || !s.sessionId) return { ok: false, reason: "not-ready" };
    if (s.saveTimer !== null) {
      clearTimeout(s.saveTimer);
      s.saveTimer = null;
    }
    await s.editChain;
    if (!s.dirty && !opts.force) return { ok: true, mtime: s.mtime, unchanged: true };
    if (s.saving) return { ok: false, reason: "busy" };

    s.saving = true;
    emit("save-state", { id, status: "…" });
    try {
      if (s.backendKind === "native" && s.handle) {
        const expected = opts.force ? undefined : (opts.expectedMtime ?? s.mtime);
        const res = await nativeLargeBackend.saveNative(s.sessionId, expected);
        s.mtime = res.mtime;
        s.totalBytes = res.totalBytes;
        s.dirty = false;
        s.externalConflict = false;
        emit("save-state", { id, status: "saved", mtime: s.mtime });
        return { ok: true, mtime: s.mtime, totalBytes: res.totalBytes };
      }

      if (s.handle) {
        if (!isNativeHandle(s.handle)) {
          if (!(await ensurePermission(s.handle, "readwrite"))) {
            throw new DOMException("permission denied", "NotAllowedError");
          }
          if (!opts.force && s.mtime) {
            const diskMtime = await lastModified(s.handle);
            if (diskMtime !== s.mtime) {
              s.externalConflict = true;
              emit("conflict", { id, session: s });
              emit("save-state", { id, status: "conflict" });
              return { ok: false, reason: "conflict" };
            }
          }
          const res = await workerLargeBackend.saveToHandle(s.sessionId, s.handle);
          s.mtime = res.mtime;
          s.totalBytes = res.totalBytes;
          s.dirty = false;
          s.externalConflict = false;
          emit("save-state", { id, status: "saved", mtime: s.mtime });
          return { ok: true, mtime: s.mtime, totalBytes: res.totalBytes };
        }
        // Fallback for older desktop shell without `bigfile_save`.
        const fullText = await workerLargeBackend.exportText(s.sessionId);
        const written = await s.handle.writeAtomic(
          fullText,
          opts.force ? undefined : (opts.expectedMtime ?? s.mtime)
        );
        await workerLargeBackend.markSaved(s.sessionId);
        s.mtime = typeof written?.mtime === "number" ? written.mtime : await lastModified(s.handle);
        s.dirty = false;
        s.externalConflict = false;
        emit("save-state", { id, status: "saved", mtime: s.mtime });
        return { ok: true, mtime: s.mtime };
      }

      // Scratch / in-memory large note persisted via caller callback.
      if (opts.saveMemory) {
        const fullText = await workerLargeBackend.exportText(s.sessionId);
        await opts.saveMemory(fullText);
        await workerLargeBackend.markSaved(s.sessionId);
        s.dirty = false;
        emit("save-state", { id, status: "saved" });
        return { ok: true };
      }
      return { ok: false, reason: "no-target" };
    } catch (err) {
      if (err && /** @type {any} */ (err).code === "conflict") {
        s.externalConflict = true;
        emit("conflict", { id, session: s });
        emit("save-state", { id, status: "conflict" });
        return { ok: false, reason: "conflict" };
      }
      console.log("[vrtti] largefile save failed", s.name, err);
      emit("save-state", { id, status: "disk write failed", err });
      return { ok: false, reason: "error", err };
    } finally {
      s.saving = false;
    }
  }

  /** @param {string} id @param {boolean} readOnly */
  function setReadOnly(id, readOnly) {
    const s = sessions.get(id);
    if (!s || s.readOnly === readOnly) return;
    s.readOnly = readOnly;
    emit("change", { id, session: s });
  }

  /** @param {string} id @param {number} fromUtf16 @param {number} toUtf16 */
  async function readRange(id, fromUtf16, toUtf16) {
    const s = sessions.get(id);
    if (!s || s.status !== "ready" || !s.sessionId) return "";
    await s.editChain;
    return backendOf(s).readRange(s.sessionId, fromUtf16, toUtf16);
  }

  return {
    events,
    get: (/** @type {string} */ id) => sessions.get(id) ?? null,
    has: (/** @type {string} */ id) => sessions.has(id),
    all: () => [...sessions.values()],
    openDiskFile,
    openMemoryText,
    openBlob,
    cancel,
    close,
    fetchWindow,
    applyEdits,
    undo,
    redo,
    search,
    replaceAll,
    format,
    cancelFormat,
    setLang,
    save,
    setReadOnly,
    readRange,
  };
}
