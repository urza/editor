// @ts-check
// Document store: the in-memory Map of buffer records and every mutation on
// them. UI never mutates records directly; it dispatches commands, commands
// call methods here, and the store emits events (architecture.md §6).
//
// Events on store.events:
//   "change"  records or their content changed -> sidebar and statusbar re-render
//   "active"  { id, previousId }               -> editor swaps states, UI re-renders
//   "evict"   { id }                           -> editor drops its cached state
//   "save"    { status }                       -> statusbar save indicator
//   "replace" { id, content }                  -> editor replaces a document wholesale
//   "lang"    { id, lang }                     -> editor swaps the language mode
//   "spell"   { id }                           -> the spellcheck languages of a note changed
//   "lock"    { ids }                          -> editor drops those states, shows the placeholder
//   "unlock"                                   -> editor re-activates a placeholder
//   "system"  { id }                            -> the hidden keyring record was written
//   "available" { id }                          -> a file came back (reconnect): re-read it
//
// Persistence: every mutation writes through to IndexedDB, content edits with
// a debounce (architecture.md §1). That one stage writes the body to where it
// lives: the IndexedDB row for a scratch record, the file for a file-backed
// one, whose row is then an index without `content` (§23).
//
// One body per note (§23): a record with `file` keeps its body in the file and
// nowhere else. `record.content` in memory is the working copy this window
// holds (every scratch record, this window's file tabs once read, and a
// record whose file write failed: `file.unwritten`). Every reader of a body
// goes through body() or textOf(); a `record.content` read outside this file
// is a bug.
//
// Encryption sits between the editor and the record (architecture.md §5,
// §13.4): for a doc with `enc`, `record.content` is age ciphertext and the
// plaintext lives only in the `plain` map below, for as long as the keyring is
// unlocked. Everything under this file (IndexedDB, disk, sync) stays
// byte-agnostic, which is what keeps encryption orthogonal to storage.

import {
  applySyncBatch,
  deleteBuffer,
  deleteHandle,
  getAllBuffers,
  getAllHandles,
  getBuffer,
  getHandle,
  newBufferRecord,
  putBuffer,
  putBuffersBatch,
  putHandle,
  MAIN_WORKSPACE,
} from "../storage/idb.js";
import {
  canRemoveFile,
  ensurePermission,
  fileIn,
  isDirectoryReachable,
  lastModified,
  listDirectory,
  permissionState,
  readFile,
  readFileBytes,
  removeEntry,
  removeFile,
  renameDirectory,
  sameEntry,
  saveFilePicker,
  writeFile,
} from "../storage/fsa.js";
import {
  attachmentIdsOf,
  sanitizeAttachments,
  summaryTitle,
  wireAttachmentMeta,
} from "../files/crypto.js";
import {
  clearLocalArchiveAttachments,
  loadLocalArchiveAttachments,
  pruneOrphanBlobs,
  schedulePulledDownloads,
  sealSpaceAttachmentsToIdb,
  syncSpaceAttachmentsDir,
} from "../files/store.js";
import { isNativeHandle, pickFile, reveal } from "../storage/native.js";
import { isDesktop } from "./capabilities.js";
import * as codec from "./codec.js";
import { deviceId } from "./device.js";
import * as age from "../crypto/age.js";
// The keyring record's merge rule lives with the keyring, not here: it is a
// fact about device lists (architecture.md §13.3). This file only knows which
// record it applies to.
import { mergeKeyringContent, readKeyringContent } from "../crypto/keyring.js";
import { needsReencrypt } from "../crypto/spaces.js";
// The one import from editor/ in this layer. Detection is a rule about a
// record, not about a view, and it lives next to the mode table it names
// (editor/lang.js explains why the two stay together).
import { detectFromName, isLang } from "../editor/lang.js";
import { on, post } from "./channel.js";
import { isRecentExpired, isSystemRecord, TRASH_KEEP } from "./lifecycle.js";
import { buildSlug, pickSpaceFileName, stemOfSpaceFile } from "./spacefiles.js";
import { emptySettings, joinCopies, mergeSettings, readSettings } from "./spellsettings.js";

/** @typedef {import("../storage/idb.js").BufferRecord} BufferRecord */

/**
 * What a device does with a space (architecture.md §25, §27): 'tab' opens
 * new remote notes as tabs in main, 'list' keeps them in the space drawer
 * (still storing full bodies locally), undefined is a space this device is
 * not a member of.
 * @typedef {'tab' | 'list' | undefined} SpaceMode
 */

/**
 * The store's view of the device's spaces. The sync client owns them (the
 * verified space logs and the settings); the store only asks, the same way it
 * asks `syncDefault`.
 * @typedef {Object} SpacesDep
 * @property {() => string | null} defaultSpace  The "New notes" space; null: Local only (§27).
 * @property {(space: string) => SpaceMode} modeOf
 * @property {(space: string) => string[]} recipients  The members' recipients,
 *   from the verified log; empty for a space this device does not know.
 * @property {(space: string) => number} logSeq  The log position applied.
 * @property {() => string[]} knownRecipients  The age recipients of the
 *   known devices (sync/client.js, knownSet): the readers of the shared
 *   settings, which belong to no space.
 * @property {() => boolean} [isLeader]  Whether this window holds the sync lock.
 * @property {() => void} [syncNow]  Ask the sync client to run a sync round.
 * @property {(id: string) => Promise<any>} [fetchDoc]  Fetch latest revision of one doc.
 * @property {(space: string) => { mode: "app" | "folder-plain" | "folder-enc", handleId?: string, path?: string }} [storageOf]
 * @property {(space: string) => Promise<void>} [clearSpaceStorage]
 */

// Fixed id, not a UUID: every device must arrive at the same record so sync
// merges one keyring instead of forking one per device (architecture.md §13.3).
export const KEYRING_ID = "keyring";
// The space every note had before spaces existed, and a device's default
// until the user picks another (architecture.md §25). A change or a record
// without a space reads as this one, which keeps an old server whole.
export const DEFAULT_SPACE = "personal";
// The keyring record's reserved space. Every device receives it, whatever its
// settings say: a device that misses the device list cannot read what the
// others encrypt to it (§13.3). It is never in the modes map.
export const KEYRING_SPACE = "keyring";
// The hidden record of the settings that all devices share: the changed
// spellcheck rules and "My words" (model/spellsettings.js). A fixed id for the
// same reason as the keyring: every device must arrive at the same record.
export const SETTINGS_ID = "shared-settings";
const SAVE_DELAY = 300;
// Slow poll for external edits. Window focus is the responsive trigger; this
// only covers a window that stays focused while another program writes.
const WATCH_INTERVAL = 30000;
const TITLE_MAX = 40;
/** Transient first-line titles for unencrypted records whose latest edits sit in a CodeMirror Text rope. @type {WeakMap<BufferRecord, string>} */
const liveFirstLines = new WeakMap();

/**
 * The first non-blank line of a text, truncated to a row's width. The derived
 * half of titleOf(), split out because encrypt() needs the same rule: it
 * stores that line as the doc's `title` while the plaintext is still readable.
 * @param {string} [text] @returns {string}
 */
export function firstLineTitle(text) {
  if (!text) return "";
  // Scan in 4 KB slices so V8 never flattens a multi-MB ConsString when the
  // title sits near the top, while still scanning to the end if > 4 KB of
  // leading whitespace precedes the first non-blank line (preventing `isEmpty`
  // / `discardEmpty` from deleting a non-empty note).
  const CHUNK = 4096;
  let start = -1;
  let nl = -1;
  for (let offset = 0; offset < text.length; offset += CHUNK) {
    const chunk = text.slice(offset, offset + CHUNK);
    if (start < 0) {
      const match = /\S/.exec(chunk);
      if (!match) continue;
      start = offset + match.index;
      const relNl = chunk.indexOf("\n", match.index);
      if (relNl >= 0) {
        nl = offset + relNl;
        break;
      }
    } else {
      const relNl = chunk.indexOf("\n");
      if (relNl >= 0) {
        nl = offset + relNl;
        break;
      }
    }
  }
  if (start < 0) return "";
  // Bound the slice so a 57 MB single-line file never copies or trims megabytes
  // just to compute a 40-char row label.
  const limitEnd = Math.min(text.length, start + TITLE_MAX + 64);
  const end = nl < 0 ? limitEnd : Math.min(nl, limitEnd);
  const trimmed = text.slice(start, end).trimEnd();
  return trimmed.length > TITLE_MAX ? trimmed.slice(0, TITLE_MAX) : trimmed;
}

/**
 * Same derived first-line rule directly over a CodeMirror `Text` rope so
 * keystrokes never flatten `doc.toString()`.
 * @param {import("@codemirror/state").Text} doc
 * @returns {string}
 */
function firstLineTitleFromDoc(doc) {
  if (doc.length === 0) return "";
  // Walk rope lines without a character cap so leading blank lines never yield
  // `firstLine: ""` on a non-empty note, while capping each individual line
  // slice so a 57 MB line never copies megabytes on every keystroke.
  const iter = doc.iterLines();
  while (!iter.next().done) {
    const line = iter.value;
    const match = /\S/.exec(line.length > 4096 ? line.slice(0, 4096) : line);
    if (match) {
      const slice = line.slice(match.index, match.index + TITLE_MAX + 64).trimEnd();
      return slice.length > TITLE_MAX ? slice.slice(0, TITLE_MAX) : slice;
    }
    if (line.length > 4096) {
      // Rare: > 4 KB of leading spaces on one line; scan remaining chunks.
      for (let off = 4096; off < line.length; off += 4096) {
        const m2 = /\S/.exec(line.slice(off, off + 4096));
        if (m2) {
          const idx = off + m2.index;
          const slice = line.slice(idx, idx + TITLE_MAX + 64).trimEnd();
          return slice.length > TITLE_MAX ? slice.slice(0, TITLE_MAX) : slice;
        }
      }
    }
  }
  return "";
}

/**
 * A file-backed body that cannot be read right now (architecture.md §23). The
 * editor shows it in the placeholder frame, search and push skip the record,
 * and nothing else happens: no empty document, no conflict copy. Read by its
 * `name` elsewhere, like LockedError, so the UI never imports this file for
 * an instanceof.
 */
export class UnavailableError extends Error {
  name = "UnavailableError";
  /**
   * @param {'permission' | 'missing' | 'error'} reason
   * @param {string} message @param {any} [cause] The disk error behind it.
   */
  constructor(reason, message, cause) {
    super(message);
    this.reason = reason;
    this.cause = cause;
  }
}

/**
 * Whether the PIN-locked notes are open in this window right now
 * (architecture.md §27). ui/pin.js owns the state and sets it here, so the
 * pure title rule below can follow it without importing the UI.
 */
let pinOpen = false;
/** @param {boolean} open */
export function setPinOpen(open) {
  pinOpen = open;
}
/** Is this note behind the PIN right now? @param {BufferRecord} record */
export function isPinLocked(record) {
  return Boolean(record.pin) && !pinOpen;
}

/** @param {BufferRecord} record @returns {string} */
export function titleOf(record) {
  // A name the user typed wins over every derived one (architecture.md §7).
  if (record.title) return record.title;

  // A locked note shows no first line: that line can hold the secret (§27).
  if (isPinLocked(record)) return "Locked note";

  // Custom disk files are named by their file name; space-folder files use
  // timestamped names on disk and show their custom title or first line instead.
  if (record.kind === "file" && record.file && !record.file.spaceManaged) {
    return record.file.name;
  }

  // Trashed custom disk files (such as encrypted local files lacking firstLine)
  // keep their filename as title in Trash.
  if (record.trashedAt && record.trashedFile && record.trashedFile.kind === "custom") {
    return record.trashedFile.name;
  }

  const fallback = record.files?.length ? summaryTitle(record.files) : "untitled";

  if (liveFirstLines.has(record)) return liveFirstLines.get(record) || fallback;

  // An encrypted note: `content` is ciphertext, so its first line is a row of
  // base64. The device keeps the first line of the text it last read or
  // wrote (§27); without one (a courier device, §5, or a sealed title it
  // could not open yet) the row says what it is.
  if (record.enc) {
    if (record.firstLine !== undefined) return record.firstLine || fallback;
    return "encrypted";
  }

  if (typeof record.content === "string") {
    return firstLineTitle(record.content) || fallback;
  }
  if (record.firstLine !== undefined) return record.firstLine || fallback;
  return fallback;
}

/**
 * @param {{keyring: import("../crypto/keyring.js").KeyRing,
 *          syncDefault?: () => boolean,
 *          spaces?: SpacesDep,
 *          workspaces: ReturnType<typeof import("./workspace.js").createWorkspaces>}} deps
 *   The keyring is a dependency, not an import: the codec resolves recipients
 *   and identities through it, and the store must follow its lock state
 *   (architecture.md §5). `syncDefault` answers "does a new document get a
 *   server target?" (§3, §13.6). A function, not a flag: the answer depends on
 *   a setting and on whether a server is configured at all, and both can change
 *   while the app runs. `workspaces` is this window's workspace and the
 *   others (architecture.md §14): "open" means a tab there, and the store
 *   writes its membership through it, never around it.
 *   `spaces` answers which space a new sync goes to and what this device does
 *   with a pulled space (§25); the default is a device with no setting yet.
 */
export function createDocStore({
  keyring,
  syncDefault = () => false,
  spaces = {
    defaultSpace: () => null,
    modeOf: () => undefined,
    recipients: () => [],
    knownRecipients: () => [],
    logSeq: () => 0,
    isLeader: () => true,
    syncNow: () => {},
    storageOf: () => ({ mode: "app" }),
    clearSpaceStorage: async () => {},
  },
  workspaces,
}) {
  /** @type {Map<string, BufferRecord>} */
  const buffers = new Map();
  /**
   * Plaintext of the encrypted docs that are readable right now. The record
   * holds ciphertext; this map holds what the editor shows and what the next
   * persist step encrypts. Cleared on lock, and never written anywhere: the
   * whole point is that plaintext lives in memory only (architecture.md §5).
   * @type {Map<string, string>}
   */
  const plain = new Map();
  /**
   * Unmaterialized CodeMirror `Text` ropes from recent keystrokes, keyed by
   * buffer id. Flattened on demand by `materialize(id)` when the 300 ms save
   * debounce fires or a reader asks for the full string. Cleared for encrypted
   * docs on lock, just like `plain`.
   * @type {Map<string, import("@codemirror/state").Text>}
   */
  const liveDocs = new Map();
  /** @type {Map<string, number>} */
  const saveTimers = new Map();
  // Live handles, keyed by handleId. IndexedDB holds the durable copy; this is
  // the one the app actually calls, loaded once at start.
  /** @type {Map<string, any>} */
  const handles = new Map();
  // Space-folder directory handles (kept separate from file `handles` so
  // `bufferForHandle` and `handleFor` never mix directory handles with files).
  /** @type {Map<string, any>} */
  const spaceDirs = new Map();
  // Per-buffer async queue serializing space-folder file creation, writes, and
  // the one-time first-line rename so concurrent operations never race.
  /** @type {Map<string, Promise<any>>} */
  const fileOps = new Map();
  // Buffers whose editor cursor has already moved past line 1 while unwritten.
  /** @type {Set<string>} */
  const line1Exited = new Set();
  // Waiters for cross-window "flush-all" before bulk space-storage conversions.
  /** @type {Map<string, (from: string) => void>} */
  const flushWaiters = new Map();
  // handleIds whose permission is not "granted" right now. A stored handle
  // loses its grant on restart unless the PWA holds "allow on every visit".
  /** @type {Set<string>} */
  const needsPermission = new Set();
  // Buffers whose last disk write failed. Purely to log once per buffer
  // instead of once per keystroke.
  /** @type {Set<string>} */
  const diskFailed = new Set();
  /**
   * Saves that started and did not end yet: buffer id -> count (persistNow).
   * @type {Map<string, number>}
   */
  const saving = new Map();
  // Buffers whose file could not be read for a re-wrap. Same reason.
  /** @type {Set<string>} */
  const readFailed = new Set();
  // Buffers whose save was skipped because the keyring locked mid-debounce.
  // Same "log once, not once per keystroke" reason as diskFailed.
  /** @type {Set<string>} */
  const encodeSkipped = new Set();
  const events = new EventTarget();
  /** @type {string | null} */
  let activeId = null;

  /**
   * Optional large-file session hooks installed by main.js so the document
   * store can stream-open, flush, reload, and skip huge bodies without
   * importing editor modules.
   * @type {{
   *   shouldStreamFile: (size: number) => boolean,
   *   startOpen?: (opts: { id: string, name: string, handle: any, size: number, mtime: number }) => void,
   *   startOpenBlob?: (opts: { id: string, name: string, blob: Blob }) => void,
   *   has: (id: string) => boolean,
   *   isDirty: (id: string) => boolean,
   *   save: (id: string) => Promise<any>,
   *   reload: (id: string) => void,
   *   markConflict: (id: string) => void,
   *   allIds: () => string[],
   * } | null}
   */
  let largeHooks = null;

  /** @param {typeof largeHooks} hooks */
  function setLargeFileHooks(hooks) {
    largeHooks = hooks;
  }

  /** @param {string} id */
  function isLargeBuffer(id) {
    return Boolean(largeHooks?.has(id));
  }

  /** @param {string} id */
  function notifyLargeEdit(id) {
    const record = buffers.get(id);
    if (!record) return;
    record.updatedAt = Date.now();
    if (id === activeId) emit("save", { status: "…" });
    emit("buffer-edit", { id });
  }

  /** @param {string} id @param {number} mtime */
  async function noteLargeSaved(id, mtime) {
    const record = buffers.get(id);
    if (!record || !record.file) return;
    record.file.mtime = mtime;
    delete record.file.unwritten;
    needsPermission.delete(record.file.handleId);
    diskFailed.delete(id);
    await persist({ ...record });
    emit("change");
  }

  /** @param {string} id @param {string} status */
  function emitLargeSave(id, status) {
    if (id === activeId) emit("save", { status });
  }

  /**
   * Persist an edited large in-memory/scratch note back to IndexedDB (explicit
   * Save on phone or idle save on desktop browser).
   * @param {string} id @param {string} text
   */
  async function saveLargeMemory(id, text) {
    const record = buffers.get(id);
    if (!record) return;
    record.updatedAt = Date.now();
    if (record.enc) {
      if (!keyring.isUnlocked) throw new Error("keyring locked");
      plain.set(id, text);
      record.firstLine = firstLineTitle(text);
      if (!(await encodeForRecord(record))) throw new Error("encode failed");
    } else {
      record.content = text;
      if (record.sync) record.firstLine = firstLineTitle(text);
    }
    markDirty(record);
    await persist({ ...record });
    emit("change");
  }

  /**
   * Stat a file-backed buffer without reading its bytes so the editor can
   * decide between streaming large-file mode and normal direct open.
   * @param {string} id
   */
  async function statFile(id) {
    const record = buffers.get(id);
    const handle = handleFor(record);
    const name = record?.file ? record.file.name : id;
    if (!record || !record.file || !handle) {
      throw new UnavailableError("missing", "no handle for " + name);
    }
    try {
      const file = await handle.getFile();
      return { size: file.size, mtime: file.lastModified, handle, name: record.file.name };
    } catch (err) {
      if (err && err.name === "NotAllowedError") {
        if (!needsPermission.has(record.file.handleId)) {
          needsPermission.add(record.file.handleId);
          emit("change");
        }
        throw new UnavailableError("permission", name + ": permission needed", err);
      }
      await refreshPermissionFlag(record, err);
      const missing = err && (err.name === "NotFoundError" || err.code === "notFound");
      throw new UnavailableError(missing ? "missing" : "error", name + ": " + err, err);
    }
  }

  /** @param {string} type @param {object} [detail] */
  function emit(type, detail) {
    events.dispatchEvent(new CustomEvent(type, { detail }));
  }

  /**
   * Intended disk form follows the `.age` file extension: a `.age` file intends
   * encrypted ciphertext on disk, and any other extension intends plain UTF-8.
   * @param {BufferRecord | undefined} record
   */
  function wantsEncryptedDisk(record) {
    return Boolean(record?.file && /\.age$/i.test(record.file.name));
  }

  /**
   * A synced file-backed note whose disk storage is plain UTF-8 (not `.age`).
   * Its wire revisions still travel as `age` ciphertext.
   * @param {BufferRecord | undefined} record
   */
  function isPlainSyncedFile(record) {
    return Boolean(
      record && record.kind === "file" && record.file && record.sync && !wantsEncryptedDisk(record)
    );
  }

  /**
   * Space-log position of the last wire revision for a synced note. Encrypted
   * records track it on `enc.spaceSeq`; plain synced files track it on `sync.spaceSeq`.
   * @param {BufferRecord} record
   */
  function wireSpaceSeq(record) {
    return record.enc?.spaceSeq ?? record.sync?.spaceSeq ?? 0;
  }

  /** Whether this window is the sync leader (defaults to true when unbound). */
  function isSyncLeader() {
    return spaces.isLeader ? spaces.isLeader() : true;
  }

  /** Storage config for `space` on this device (defaults to in-app). @param {string} space */
  function storageOf(space) {
    return spaces.storageOf ? spaces.storageOf(space) : { mode: /** @type {"app"} */ ("app") };
  }

  /**
   * Load and cache the directory handle backing a desktop space folder.
   * @param {string} space
   * @returns {Promise<any | null>}
   */
  async function spaceDirHandle(space) {
    const cfg = storageOf(space);
    if (!cfg || cfg.mode === "app" || !cfg.handleId) return null;
    if (spaceDirs.has(cfg.handleId)) return spaceDirs.get(cfg.handleId);
    const stored = await getHandle(cfg.handleId).catch(() => undefined);
    if (!stored?.handle) return null;
    spaceDirs.set(cfg.handleId, stored.handle);
    return stored.handle;
  }

  /**
   * List a space folder once and return lowercase entry names for
   * case-insensitive collision picking.
   * @param {any} dir
   * @param {string} [excludeName]
   * @returns {Promise<Set<string>>}
   */
  async function folderLowerNames(dir, excludeName) {
    const entries = await listDirectory(dir);
    const set = new Set(entries.map((e) => e.name.toLowerCase()));
    if (excludeName) set.delete(excludeName.toLowerCase());
    return set;
  }

  /**
   * Serialize file creation, writes, and one-time first-line rename per buffer.
   * @template T @param {string} id @param {() => Promise<T>} fn @returns {Promise<T>}
   */
  function runFileOp(id, fn) {
    const prev = fileOps.get(id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    fileOps.set(id, next);
    next.finally(() => {
      if (fileOps.get(id) === next) fileOps.delete(id);
    });
    return next;
  }

  /**
   * Whether a synced note currently deviates from its space's storage place or
   * disk form (so the row menu shows "Follow space").
   * @param {BufferRecord | undefined} record
   */
  function hasSpaceOverride(record) {
    if (!record || !record.sync || isSystemRecord(record) || record.trashedAt) return false;
    if (!record.spaceOverride) return false;
    const cfg = storageOf(spaceOf(record));
    const actualPlace = !record.file
      ? "app"
      : record.file.spaceManaged
        ? "space-folder"
        : "custom-file";
    const actualForm = record.enc ? "enc" : "plain";
    if (cfg.mode === "app") return actualPlace !== "app";
    const wantForm = cfg.mode === "folder-enc" ? "enc" : "plain";
    return actualPlace !== "space-folder" || actualForm !== wantForm;
  }

  /**
   * Whether an unwritten new note should create its initial `yyyy-MM-dd-HH-mm`
   * space-folder file on first edit.
   * @param {BufferRecord | undefined} record
   */
  function needsSpaceFolderCreation(record) {
    if (
      !record ||
      record.file ||
      record.spaceOverride?.place ||
      !record.sync ||
      isSystemRecord(record) ||
      record.trashedAt ||
      record.sync.tombstone
    ) {
      return false;
    }
    const cfg = storageOf(spaceOf(record));
    return cfg.mode === "folder-plain" || cfg.mode === "folder-enc";
  }

  /**
   * Initialize a brand-new empty note for `space` in memory without creating a
   * disk file yet. Closing before any edit discards it with zero disk I/O.
   * @param {BufferRecord} record @param {string} space
   */
  async function initNewSpaceRecord(record, space) {
    const cfg = storageOf(space);
    if (cfg.mode === "folder-plain") {
      record.sync = { rev: 0, dirty: false, space };
      record.firstLine = "";
      return;
    }
    await sealForSpace(record, space);
    // Held back from sync until the first edit or custom title (`dirtyRecords`
    // also guards `rev === 0 && isEmpty(b)`).
    if (record.sync) record.sync.dirty = false;
  }

  on("file-handle", ({ kind, id }) => {
    if (!id) return;
    if (kind === "delete") {
      handles.delete(id);
      spaceDirs.delete(id);
      needsPermission.delete(id);
      return;
    }
    if (kind === "put") {
      void getHandle(id).then((stored) => {
        if (!stored?.handle) return;
        if (stored.kind === "directory" && stored.space) {
          spaceDirs.set(id, stored.handle);
        } else if (stored.kind !== "directory") {
          handles.set(id, stored.handle);
          needsPermission.delete(id);
        }
      });
    }
  });

  on("flush-all", ({ reqId }) => {
    void flushAll().finally(() => post("flushed-all", { reqId, from: workspaces.id }));
  });

  on("flushed-all", ({ reqId, from }) => {
    flushWaiters.get(reqId)?.(from);
  });

  /** Flush pending saves in this window and every live sibling window. */
  async function flushAllWindows() {
    await flushAll();
    const live = await workspaces.liveSet();
    const pending = new Set([...live].filter((id) => id !== workspaces.id));
    if (pending.size === 0) return;
    await new Promise((resolve) => {
      const reqId = crypto.randomUUID();
      const finish = () => {
        clearTimeout(timer);
        flushWaiters.delete(reqId);
        resolve(undefined);
      };
      const timer = setTimeout(finish, 500);
      flushWaiters.set(reqId, (from) => {
        pending.delete(from);
        if (pending.size === 0) finish();
      });
      post("flush-all", { reqId });
    });
  }

  /**
   * Flatten any pending CodeMirror `Text` rope for `id` into `plain` (encrypted)
   * or `record.content` (plaintext). Safe and O(1) when no rope is pending.
   * @param {string} id
   */
  function materialize(id) {
    const doc = liveDocs.get(id);
    if (!doc) return;
    liveDocs.delete(id);
    const record = buffers.get(id);
    if (!record) return;
    liveFirstLines.delete(record);
    const text = doc.toString();
    if (record.enc) {
      if (plain.has(id) && keyring.isUnlocked) plain.set(id, text);
    } else {
      record.content = text;
    }
  }

  /**
   * Broadcast a stored buffer row to sibling windows, omitting bodies above
   * 64 KB so autosaving a multi-MB note never structured-clones megabytes on
   * the main thread; recipients read the stored row via `getBuffer(id)`.
   * @param {BufferRecord} row
   */
  function postBuffer(row) {
    if (typeof row.content === "string" && row.content.length > 65536) {
      post("buffer", { record: { ...withoutBody(row), bodyOmitted: true } });
    } else {
      post("buffer", { record: row });
    }
  }

  /**
   * IndexedDB, then the other windows (architecture.md §14.2). Every buffer
   * write in this module goes through here, so no window ever needs to
   * re-read the store to learn what another one wrote.
   * @param {BufferRecord} record
   */
  async function persist(record) {
    // The one place a file-backed body is kept out of the row and out of the
    // message (§23): its body is the file, and a second copy here is the
    // two-bodies bug §23 removed. A copy, never a delete on the argument:
    // some callers hand in the live record, whose `content` is the working
    // copy of an open tab. `unwritten` is the exception: the file write
    // failed, so the row is the only place the text survives a crash.
    const row =
      record.file && !record.file.unwritten ? withoutBody(record) : record;
    await putBuffer(row);
    postBuffer(row);
  }

  /** @param {BufferRecord} record @returns {BufferRecord} */
  function withoutBody(record) {
    const { content, ...index } = record;
    return index;
  }

  /** Is this one of this window's tabs? Only those hold a file body in memory. @param {string} id */
  function isMyTab(id) {
    return workspaces.current().tabs.includes(id);
  }

  /**
   * Forget the working copy of a record that left this window's tabs (§23): a
   * record in Recent has no body in memory in any window. An `unwritten` body
   * stays, because the file does not hold it yet.
   * @param {BufferRecord} record
   */
  function dropBody(record) {
    liveDocs.delete(record.id);
    liveFirstLines.delete(record);
    plain.delete(record.id);
    if (record.file && !record.file.unwritten) delete record.content;
  }

  /** @param {string} id */
  async function remove(id) {
    await deleteBuffer(id);
    post("buffer-deleted", { id });
  }

  // The keyring record (architecture.md §13.3) is a buffer record so that it
  // persists and syncs on the existing path, but it is not a document: it holds
  // the device list, it has no text a user would ever edit, and it must never
  // appear in the sidebar, in Recent, or in search. These two functions are the
  // only way the UI reaches records, so filtering here hides it everywhere.
  // Do not drop this filter to "simplify"; the sidebar would grow a row of raw
  // JSON and closing it would corrupt the keyring.
  // The shared settings record (SETTINGS_ID) is hidden by the same filter.
  /** @param {BufferRecord} record */
  function isDocument(record) {
    return !isSystemRecord(record);
  }

  // This window's tabs, in tab order (architecture.md §14). A tab whose
  // record is gone (deleted elsewhere) is skipped, never shown as a hole.
  function openBuffers() {
    /** @type {BufferRecord[]} */
    const open = [];
    for (const id of workspaces.current().tabs) {
      const record = buffers.get(id);
      if (record && isDocument(record)) open.push(record);
    }
    return open;
  }

  // Optional per-window visibility predicate installed by ui/sidebar.js for
  // the desktop View space filter (§28), so closing or trashing the active tab
  // prefers the next visible tab without coupling the store to UI state.
  /** @type {(record: BufferRecord) => boolean} */
  let isTabVisible = () => true;

  /** @param {((record: BufferRecord) => boolean) | null | undefined} fn */
  function setVisibleFilter(fn) {
    isTabVisible = typeof fn === "function" ? fn : () => true;
  }

  /**
   * Pick the next tab to activate after closing or removing a tab. Prefers a
   * tab visible under the active space filter, then any remaining open tab.
   * @param {number} index @param {number} visIndex
   */
  function nextOpenTab(index, visIndex) {
    const open = openBuffers();
    const visible = open.filter(isTabVisible);
    if (visible.length > 0) {
      return visible[Math.min(Math.max(visIndex, 0), visible.length - 1)];
    }
    if (open.length > 0) {
      return open[Math.min(Math.max(index, 0), open.length - 1)];
    }
    return null;
  }

  // Separate empty discard (and offline permanent delete) from user trash (§28).
  /** @param {BufferRecord | undefined} record */
  function isEmptyDiscard(record) {
    return Boolean(record?.sync?.tombstone === "deleted" && !record.trashedAt);
  }
  /** @param {BufferRecord | undefined} record */
  function isUserTrashed(record) {
    return Boolean(record?.sync?.tombstone === "deleted" && record.trashedAt);
  }

  // All closed live documents (open in no workspace). Kept for warmPreviews
  // and discardEmpty; the sidebar reads recentBuffers() and closedSpaceBuffers().
  function closedBuffers() {
    const open = workspaces.openSet();
    return [...buffers.values()]
      .filter(
        (b) =>
          !open.has(b.id) &&
          isDocument(b) &&
          !b.trashedAt &&
          b.sync?.tombstone !== "deleted" &&
          !b.sync?.forget
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Closed local scratch notes and local files (no sync target; §28). */
  function recentBuffers() {
    const open = workspaces.openSet();
    return [...buffers.values()]
      .filter((b) => !open.has(b.id) && isDocument(b) && !b.trashedAt && !b.sync)
      .sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt));
  }

  /** Closed synced notes cached locally for one space (§28). @param {string} space */
  function closedSpaceBuffers(space) {
    const open = workspaces.openSet();
    return [...buffers.values()]
      .filter(
        (b) =>
          !open.has(b.id) &&
          isDocument(b) &&
          !b.trashedAt &&
          Boolean(b.sync) &&
          b.sync?.tombstone !== "deleted" &&
          !b.sync?.forget &&
          spaceOf(b) === space
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  // ---- Trash & Recent expiry (architecture.md §22, §28) -------------------

  /** The trashed documents, newest first. */
  function trashed() {
    return [...buffers.values()]
      .filter((b) => isDocument(b) && b.trashedAt)
      .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));
  }

  /**
   * Keep a record instead of removing it: a `deleted` tombstone reached it or
   * this device lost its space. Captures `originSpace` before dropping `sync`
   * so Trash can offer Restore to <space> while this device stays a member (§28).
   * Preserves an existing `trashedAt` (concurrent remote delete on an offline
   * user-trashed note).
   * @param {BufferRecord} record
   */
  async function trash(record) {
    if (record.sync?.space && !isSystemRecord(record)) {
      record.originSpace = record.sync.space;
    }
    record.trashedAt ??= Date.now();
    delete record.closedAt;
    delete record.sync;
    delete record.pendingPull;
    liveDocs.delete(record.id);
    liveFirstLines.delete(record);
    plain.delete(record.id);
    await persist({ ...record });
  }

  /** @param {any} err */
  function isNotFoundErr(err) {
    if (!err) return false;
    if (err instanceof UnavailableError) return err.reason === "missing" || isNotFoundErr(err.cause);
    return err.name === "NotFoundError" || err.code === "notFound";
  }

  /**
   * Drop one file handle from memory, IndexedDB, and sibling windows.
   * @param {string | undefined} handleId
   */
  async function deleteHandleRecord(handleId) {
    if (!handleId) return;
    handles.delete(handleId);
    needsPermission.delete(handleId);
    await deleteHandle(handleId);
    post("file-handle", { kind: "delete", id: handleId });
  }

  /**
   * Prepare the IndexedDB body for a note entering 30-day Trash. Synced notes
   * always rest encrypted in IndexedDB: already-armored ciphertext stays as-is,
   * while plain space text encrypts with `"space"` when the space's recipients
   * are known, falling back to `"this-device"` when they are empty (for example
   * after `loseSpace`). Local plain notes remain plain in Trash.
   * @param {BufferRecord} record
   * @param {string} rawContent
   * @param {string | undefined} space
   * @param {import("../storage/idb.js").EncMeta} [existingEnc]
   * @param {string} [existingFirstLine]
   * @returns {Promise<{ content: string, enc?: import("../storage/idb.js").EncMeta, firstLine?: string }>}
   */
  async function sealTrashBody(record, rawContent, space, existingEnc, existingFirstLine) {
    if (!space) {
      return {
        content: rawContent,
        enc: record.enc ? { ...record.enc } : undefined,
        firstLine: record.enc
          ? (record.firstLine ?? firstLineTitle(plain.get(record.id) ?? ""))
          : undefined,
      };
    }
    if (age.isArmored(rawContent)) {
      return {
        content: rawContent,
        enc: existingEnc ? { ...existingEnc } : record.enc ? { ...record.enc } : codec.newEncMeta("space"),
        firstLine: existingFirstLine ?? record.firstLine,
      };
    }
    const members = spaces.recipients(space);
    if (members.length > 0 && keyring.isSetUp) {
      const seq = spaces.logSeq(space);
      /** @type {import("../storage/idb.js").EncMeta} */
      const enc = { v: 1, preset: "space", spaceSeq: seq };
      const content = await codec.encode(rawContent, enc, keyring, members);
      return { content, enc, firstLine: firstLineTitle(rawContent) };
    }
    if (keyring.isSetUp) {
      const enc = codec.newEncMeta("this-device");
      const content = await codec.encode(rawContent, enc, keyring);
      return { content, enc, firstLine: firstLineTitle(rawContent) };
    }
    return { content: rawContent, firstLine: firstLineTitle(rawContent) };
  }

  /**
   * Write a trashed custom file back to its remembered handle (`tf.handleId`).
   * Returns true if the record is now linked to the custom file (even if the
   * disk write failed and held the body as `file.unwritten`), false if the
   * handle no longer exists at all.
   * @param {BufferRecord} record
   * @param {NonNullable<BufferRecord["trashedFile"]>} tf
   * @param {{ space?: string, text?: string, wireCiphertext?: string, persistRecord?: boolean }} [opts]
   * @returns {Promise<boolean>}
   */
  async function writeBackCustomFile(record, tf, opts = {}) {
    if (!tf.handleId) return false;
    let handle = handles.get(tf.handleId);
    if (!handle) {
      const stored = await getHandle(tf.handleId).catch(() => undefined);
      if (stored?.handle) {
        handle = stored.handle;
        handles.set(tf.handleId, handle);
      }
    }
    if (!handle) {
      delete record.trashedFile;
      return false;
    }
    const wantEnc = tf.form === "enc" || (!tf.form && Boolean(record.enc));
    const prevSpaceSeq = wireSpaceSeq(record);
    /** @type {string} */
    let diskContent;
    /** @type {string | undefined} */
    let decoded = opts.text;

    if (wantEnc) {
      if (opts.wireCiphertext && age.isArmored(opts.wireCiphertext)) {
        diskContent = opts.wireCiphertext;
      } else if (record.enc && typeof record.content === "string" && age.isArmored(record.content)) {
        diskContent = record.content;
      } else {
        if (decoded === undefined) {
          decoded = record.enc ? await plainOf(record) : (record.content ?? "");
        }
        if (decoded === undefined) return false;
        const preset = opts.space ? "space" : "this-device";
        const probe = { ...record, enc: codec.newEncMeta(preset) };
        diskContent = await encodeFor(probe, decoded);
        record.enc = probe.enc;
        record.firstLine = probe.firstLine;
      }
    } else {
      if (decoded === undefined) {
        decoded = record.enc ? await plainOf(record) : (record.content ?? "");
      }
      if (decoded === undefined) return false;
      diskContent = decoded;
      delete record.enc;
      plain.delete(record.id);
      if (record.sync) record.sync.spaceSeq = prevSpaceSeq;
      if (opts.space) record.firstLine = firstLineTitle(diskContent);
      else delete record.firstLine;
    }

    record.kind = "file";
    record.file = {
      handleId: tf.handleId,
      name: tf.name,
      ...(tf.path ? { path: tf.path } : {}),
    };
    delete record.trashedFile;
    record.content = diskContent;
    if (wantEnc && decoded !== undefined && isMyTab(record.id)) plain.set(record.id, decoded);

    try {
      if (!(await ensurePermission(handle, "readwrite"))) {
        throw new Error("permission not granted");
      }
      const written = await writeFile(handle, diskContent);
      record.file.mtime =
        typeof written?.mtime === "number" ? written.mtime : await lastModified(handle);
      wrote(record);
    } catch (err) {
      await failWrite(record, err);
    }

    if (opts.persistRecord ?? true) await persist({ ...record });
    if (!isMyTab(record.id)) dropBody(record);
    return true;
  }

  /**
   * Write a restored or revived note back to disk when its space or saved
   * `trashedFile` belongs on disk. Shared across all three restore/revive
   * paths: offline in-place Restore to space, post-push Restore / Restore to
   * space, and remote edit revival of an offline-trashed note in applyRemote().
   *
   * @param {BufferRecord} record
   * @param {{
   *   space?: string,
   *   trashedFile?: BufferRecord["trashedFile"],
   *   text?: string,
   *   wireCiphertext?: string,
   *   persistRecord?: boolean,
   * }} [opts]
   */
  async function restoreDiskPlacement(record, opts = {}) {
    const tf = opts.trashedFile ?? record.trashedFile;
    const space = opts.space ?? (record.sync ? spaceOf(record) : undefined);

    if (space) {
      if (record.spaceOverride?.place === "app") {
        if (tf?.handleId) await deleteHandleRecord(tf.handleId);
        delete record.trashedFile;
        if (opts.persistRecord) await persist({ ...record });
        return;
      }
      if (record.spaceOverride?.place === "custom-file" && tf?.kind === "custom" && tf.handleId) {
        const wantPlain = tf.form !== "enc" && (tf.form === "plain" || !record.enc);
        if (!wantPlain || opts.text !== undefined || keyring.isUnlocked) {
          const wroteCustom = await writeBackCustomFile(record, tf, {
            space,
            text: opts.text,
            wireCiphertext: opts.wireCiphertext,
            persistRecord: opts.persistRecord,
          });
          if (wroteCustom) return;
        } else {
          // Locked while reviving a custom plain file: keep trashedFile so
          // the note stays safely encrypted in IndexedDB until unlock.
          if (opts.persistRecord) await persist({ ...record });
          return;
        }
      }
      if (tf?.handleId) await deleteHandleRecord(tf.handleId);
      delete record.trashedFile;
      const cfg = storageOf(space);
      if (cfg.mode !== "app") {
        const savedForm = !record.spaceOverride?.place ? record.spaceOverride?.form : undefined;
        const wantForm = savedForm ?? (cfg.mode === "folder-plain" ? "plain" : "enc");
        const needUnlock = wantForm === "plain" && opts.text === undefined && !keyring.isUnlocked;
        if (!needUnlock) {
          try {
            await placeInSpace(record, {
              space,
              text: opts.text,
              wireCiphertext: opts.wireCiphertext,
              persistRecord: opts.persistRecord ?? true,
              targetForm: savedForm,
              keepFormOverride: Boolean(savedForm),
            });
            return;
          } catch (err) {
            console.log("[vrtti] restore to space folder deferred:", record.id, err);
          }
        }
      } else if (!record.spaceOverride?.place && record.spaceOverride?.form) {
        delete record.spaceOverride;
      }
      if (opts.persistRecord) await persist({ ...record });
      return;
    }

    if (tf?.kind === "custom" && tf.handleId) {
      const wroteCustom = await writeBackCustomFile(record, tf, {
        text: opts.text,
        persistRecord: opts.persistRecord,
      });
      if (wroteCustom) return;
    }

    if (tf?.handleId) await deleteHandleRecord(tf.handleId);
    delete record.trashedFile;
    if (opts.persistRecord) await persist({ ...record });
  }

  /**
   * Explicit user Move to trash across all four note states (local in app,
   * local file, space in app, space file). Saves the body into 30-day Trash,
   * deletes any linked disk file before mutating the record, and queues a
   * `deleted` tombstone for synced notes with `rev > 0`. Refuses cleanly
   * without mutating the record when the linked file cannot be deleted on disk.
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async function trashBuffer(id) {
    const record = buffers.get(id);
    if (!record || !isDocument(record) || record.trashedAt) return false;
    materialize(id);
    const pending = saveTimers.has(id);
    dropTimers(id);
    if (pending) await persistNow(id);

    const space = record.sync ? spaceOf(record) : undefined;
    /** @type {BufferRecord["trashedFile"]} */
    let trashedFile;
    /** @type {string | undefined} */
    let trashBody;
    /** @type {import("../storage/idb.js").EncMeta | undefined} */
    let trashEnc = record.enc ? { ...record.enc } : undefined;
    /** @type {string | undefined} */
    let trashFirstLine = record.firstLine;
    /** @type {string | undefined} */
    let oldSpaceHandleId;

    if (record.kind === "file" && record.file) {
      const handle = handleFor(record);
      if (!handle || !canRemoveFile(handle)) {
        throw new Error("trash: cannot delete file on disk");
      }
      // Read the body BEFORE deleting the disk file so 30-day Trash always
      // holds the latest text (working copy, `file.unwritten`, or disk read).
      /** @type {string} */
      let raw;
      /** @type {import("../storage/idb.js").EncMeta | undefined} */
      let fetchedEnc;
      /** @type {string | undefined} */
      let fetchedFirstLine;
      if (typeof record.content === "string") {
        raw = record.content;
      } else {
        try {
          raw = await body(id);
        } catch (err) {
          if (isNotFoundErr(err)) {
            if (record.sync && record.sync.rev > 0) {
              if (
                (typeof navigator !== "undefined" && navigator.onLine === false) ||
                !spaces.fetchDoc
              ) {
                throw err;
              }
              let fetched;
              try {
                fetched = await spaces.fetchDoc(id);
              } catch (fetchErr) {
                if (fetchErr && /** @type {any} */ (fetchErr).status === 404) {
                  await forget(id);
                  await closeHere(id);
                  return true;
                }
                throw err;
              }
              if (!fetched || fetched.kind !== "text" || typeof fetched.content !== "string") {
                await forget(id);
                await closeHere(id);
                return true;
              }
              raw = fetched.content;
              fetchedEnc = fetched.meta?.enc;
              const sealedMeta = await unseal(fetched.meta?.sealed);
              if (sealedMeta?.line !== undefined) fetchedFirstLine = sealedMeta.line;
            } else {
              // Local file (or never-pushed synced file) is already gone on disk
              // and has no working copy in memory: remove the dead row cleanly.
              await forget(id);
              await closeHere(id);
              return true;
            }
          } else {
            throw err;
          }
        }
      }
      const sealed = await sealTrashBody(record, raw, space, fetchedEnc, fetchedFirstLine);
      trashBody = sealed.content;
      trashEnc = sealed.enc;
      trashFirstLine = sealed.firstLine;

      const form = wantsEncryptedDisk(record) ? "enc" : "plain";
      if (record.file.spaceManaged) {
        trashedFile = { kind: "space", name: record.file.name, form };
        oldSpaceHandleId = record.file.handleId;
      } else {
        trashedFile = {
          kind: "custom",
          handleId: record.file.handleId,
          name: record.file.name,
          ...(record.file.path ? { path: record.file.path } : {}),
          form,
        };
      }

      // Seal space-folder attachments into IndexedDB BEFORE deleting `<stem>/`
      // so 30-day Trash and Restore work even offline.
      if (record.file.spaceManaged && record.files?.length && space) {
        const dir = await spaceDirHandle(space);
        if (dir) {
          const stem = stemOfSpaceFile(record.file.name);
          await sealSpaceAttachmentsToIdb(dir, stem, record.files, {
            encrypted: wantsEncryptedDisk(record),
            onServer: Boolean(record.sync && record.sync.rev > 0),
          }).catch((err) => console.log("[vrtti] sealing space attachments for trash failed:", id, err));
        }
      }

      // Delete the file on disk BEFORE mutating the record. Treat NotFoundError
      // as already gone; any other error refuses Move to trash without change.
      try {
        await removeFile(handle);
      } catch (err) {
        if (!isNotFoundErr(err)) throw err;
      }
      if (record.file.spaceManaged && record.files?.length && space) {
        const dir = await spaceDirHandle(space);
        if (dir) {
          await removeEntry(dir, stemOfSpaceFile(record.file.name), {
            recursive: true,
            ignoreMissing: true,
          }).catch(() => {});
        }
      }
    } else if (space && !record.enc) {
      const sealed = await sealTrashBody(record, record.content ?? "", space);
      trashBody = sealed.content;
      trashEnc = sealed.enc;
      trashFirstLine = sealed.firstLine;
    }

    if (oldSpaceHandleId) await deleteHandleRecord(oldSpaceHandleId);

    const now = Date.now();
    if (trashedFile) {
      record.trashedFile = trashedFile;
      delete record.file;
      record.kind = "scratch";
      diskFailed.delete(id);
    }
    if (trashBody !== undefined) record.content = trashBody;
    if (trashEnc) record.enc = trashEnc;
    else delete record.enc;
    if (trashFirstLine !== undefined) record.firstLine = trashFirstLine;
    else delete record.firstLine;
    delete record.pendingPull;
    record.trashedAt = now;
    delete record.closedAt;
    liveDocs.delete(id);
    liveFirstLines.delete(record);
    plain.delete(id);

    if (record.sync) {
      record.updatedAt = now;
      if (record.sync.tombstone === "detached") {
        // Keep any legacy pending detach from an older build as a detach (§28).
        if (record.sync.rev > 0) {
          record.sync = { ...record.sync, dirty: true };
        } else {
          delete record.sync;
          await toLocal(record);
        }
      } else {
        const s = spaceOf(record);
        record.originSpace = s;
        if (record.sync.rev > 0) {
          const priorDirty = Boolean(record.sync.dirty && !record.sync.rewrap);
          // Spread `record.sync` so a pending `purge` (§5, §27) survives.
          record.sync = {
            ...record.sync,
            rev: record.sync.rev,
            dirty: true,
            space: s,
            tombstone: "deleted",
            priorDirty,
          };
          delete record.sync.spaceSeq;
        } else {
          // Never pushed to the server: settle directly into local Trash.
          delete record.sync;
        }
      }
    }
    await persist({ ...record });
    await closeHere(id);
    return true;
  }

  /**
   * Convert a pending offline tombstone record into a hidden empty tombstone so
   * it disappears from Trash immediately while still pushing its tombstone (and
   * any `purge`) until afterPush forgets it (§28).
   * @param {BufferRecord} record
   */
  async function hidePendingDelete(record) {
    if (record.trashedFile?.handleId) {
      await deleteHandleRecord(record.trashedFile.handleId);
    }
    delete record.trashedFile;
    delete record.trashedAt;
    delete record.originSpace;
    delete record.closedAt;
    delete record.title;
    delete record.firstLine;
    delete record.files;
    record.content = "";
    liveDocs.delete(record.id);
    liveFirstLines.delete(record);
    plain.delete(record.id);
    if (record.sync) {
      const tombstone = record.sync.tombstone ?? "deleted";
      /** @type {import("../storage/idb.js").SyncState} */
      const next = {
        ...record.sync,
        rev: record.sync.rev,
        dirty: true,
        space: spaceOf(record),
        tombstone,
      };
      delete next.priorDirty;
      if (tombstone !== "deleted") next.forget = true;
      record.sync = next;
    }
    await persist({ ...record });
    emit("change");
  }

  /**
   * Delete a trashed note immediately (§28). If an offline tombstone (`deleted`
   * or `detached`) is still waiting to push, hides and wipes it until afterPush
   * forgets it.
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async function deleteForever(id) {
    const record = buffers.get(id);
    if (!record || !record.trashedAt) return false;
    dropTimers(id);
    if (record.sync?.tombstone) {
      await hidePendingDelete(record);
      return true;
    }
    await forget(id);
    return true;
  }

  /**
   * Copy non-sync metadata onto a freshly minted restore record.
   * @param {BufferRecord} target @param {BufferRecord} source
   */
  function copyNoteMeta(target, source) {
    if (source.title) target.title = source.title;
    if (source.lang) target.lang = source.lang;
    if (source.langSource) target.langSource = source.langSource;
    if (source.spellOff?.length) target.spellOff = [...source.spellOff];
    if (source.pin) target.pin = true;
    if (source.files?.length) target.files = source.files.map(wireAttachmentMeta);
  }

  /**
   * Restore a trashed note (§28).
   * - `toSpace: true`: puts the note back into its `originSpace`, writes its
   *   file back to disk when applicable via `restoreDiskPlacement`, and opens
   *   it in the current workspace. While the delete tombstone is still pending
   *   offline, cancels the tombstone in place (preserving `priorDirty`,
   *   `rewrap`, and `purge`); once settled, mints a fresh `docId` and seals for
   *   current space members so re-sync never hits a 409 loop.
   * - `toSpace: false`: restores a local custom file back to its path in Recent,
   *   or restores a trashed space/in-app note as an in-app local copy in Recent
   *   with no space-folder file.
   *
   * @param {string} id
   * @param {{toSpace?: boolean}} [opts]
   */
  async function restore(id, { toSpace = false } = {}) {
    const record = buffers.get(id);
    if (!record || !record.trashedAt) return null;

    if (toSpace && !(record.kind === "file" && record.file && !record.enc)) {
      const space = record.originSpace ?? record.sync?.space;
      if (!space || spaces.modeOf(space) === undefined) return null;
      if (isUserTrashed(record) && record.sync) {
        // Offline delete has not reached the server yet: undo in place,
        // keeping `purge` and `rewrap` intact by spreading `record.sync`.
        const spaceMode = storageOf(space).mode;
        const effectiveForm =
          record.spaceOverride?.place === "app" || spaceMode === "app"
            ? "enc"
            : record.spaceOverride?.place === "custom-file"
              ? (record.trashedFile?.form ?? "enc")
              : (record.spaceOverride?.form ?? (spaceMode === "folder-plain" ? "plain" : "enc"));
        if (effectiveForm === "plain" && !keyring.isUnlocked) {
          throw new Error("restore: the keyring is locked");
        }
        const dirty = Boolean(
          record.sync.priorDirty || record.sync.rewrap || record.sync.purge
        );
        const tf = record.trashedFile;
        delete record.trashedAt;
        delete record.originSpace;
        delete record.closedAt;
        /** @type {import("../storage/idb.js").SyncState} */
        const nextSync = { ...record.sync, dirty, space };
        delete nextSync.tombstone;
        delete nextSync.priorDirty;
        delete nextSync.forget;
        record.sync = nextSync;
        record.updatedAt = Date.now();
        await restoreDiskPlacement(record, { space, trashedFile: tf, persistRecord: true });
        await workspaces.addTab(record.id);
        activate(record.id);
        emit("change");
        return record;
      }
      if (!keyring.isUnlocked) throw new Error("restore: the keyring is locked");
      // Legacy pre-Step-5 file-backed trashed records keep their body on disk
      // (`content` was stripped by persist), so read through body() if needed.
      const encoded = record.file ? await body(record.id) : (record.content ?? "");
      const text = record.enc ? await plainOf(record, encoded) : encoded;
      if (text === undefined) throw new Error("restore: this note cannot be read here");
      const now = Date.now();
      /** @type {BufferRecord} */
      const fresh = {
        id: crypto.randomUUID(),
        content: text,
        createdAt: record.createdAt || now,
        updatedAt: now,
        origin: await deviceId(),
      };
      if (record.kind === "file" && record.file) {
        fresh.kind = "file";
        fresh.file = { ...record.file };
      }
      if (record.spaceOverride) fresh.spaceOverride = { ...record.spaceOverride };
      copyNoteMeta(fresh, record);
      await sealForSpace(fresh, space);
      buffers.set(fresh.id, fresh);
      if (fresh.file) {
        await persist({ ...fresh });
      } else {
        await restoreDiskPlacement(fresh, {
          space,
          trashedFile: record.trashedFile,
          text,
          persistRecord: true,
        });
      }
      await workspaces.addTab(fresh.id);
      activate(fresh.id);
      // Detach any handle adopted by `fresh` before forget(record.id) so the
      // shared handle row stays in IndexedDB.
      delete record.file;
      if (fresh.file?.handleId && record.trashedFile?.handleId === fresh.file.handleId) {
        delete record.trashedFile;
      }
      await forget(record.id);
      emit("change");
      return fresh;
    }

    // Local custom file restored from Trash: recreate the file on disk and
    // return the record to Recent with its handle re-linked.
    if (!record.originSpace && record.trashedFile?.kind === "custom") {
      const now = Date.now();
      delete record.trashedAt;
      delete record.originSpace;
      record.updatedAt = now;
      record.closedAt = now;
      await restoreDiskPlacement(record, { persistRecord: true });
      emit("change");
      return record;
    }

    // Legacy pre-Step-5 trashed file-backed record restored locally: keep its handle.
    if (record.kind === "file" && record.file) {
      delete record.trashedAt;
      delete record.originSpace;
      await toLocal(record);
      const now = Date.now();
      record.updatedAt = now;
      record.closedAt = now;
      await persist({ ...record });
      emit("change");
      return record;
    }

    // Restore as local into Recent with a fresh docId and NO disk file (avoids
    // 409 loop if later re-synced to a space, and never writes to a space
    // folder). Decrypt `space` ciphertext into plain local text, while keeping
    // `this-device` local encryption encrypted at rest.
    const now = Date.now();
    /** @type {BufferRecord} */
    const fresh = {
      id: crypto.randomUUID(),
      content: record.content ?? "",
      createdAt: record.createdAt || now,
      updatedAt: now,
      closedAt: now,
    };
    copyNoteMeta(fresh, record);
    if (record.enc?.preset === "space") {
      const decoded = await plainOf(record);
      if (decoded !== undefined) {
        fresh.content = decoded;
      } else {
        // Unreadable courier note: keep ciphertext under local preset.
        fresh.enc = codec.newEncMeta("this-device");
        if (record.firstLine !== undefined) fresh.firstLine = record.firstLine;
      }
    } else if (record.enc) {
      fresh.enc = { ...record.enc };
      if (record.firstLine !== undefined) fresh.firstLine = record.firstLine;
    }
    buffers.set(fresh.id, fresh);
    await persist({ ...fresh });

    if (record.sync?.tombstone) {
      // Keep pushing the pending tombstone (`deleted` or `detached`) independently.
      await hidePendingDelete(record);
    } else {
      await forget(record.id);
    }
    emit("change");
    return fresh;
  }

  /**
   * One-time upgrade stamp: closed local records from before §28 carry no
   * `closedAt`. Stamping `now` on first launch starts their 30-day clock from
   * the upgrade instead of retroactively dumping old Recent archives into Trash.
   * @param {number} [now]
   */
  async function stampMissingClosedAt(now = Date.now()) {
    const open = workspaces.openSet();
    /** @type {BufferRecord[]} */
    const puts = [];
    for (const record of [...buffers.values()]) {
      if (open.has(record.id) || !isDocument(record)) continue;
      if (record.trashedAt || record.sync || record.closedAt !== undefined) continue;
      if (isEmpty(record)) continue;
      record.closedAt = now;
      const copy = { ...record };
      puts.push(copy.file && !copy.file.unwritten ? withoutBody(copy) : copy);
    }
    if (puts.length > 0) {
      await putBuffersBatch({ puts });
      for (const row of puts) postBuffer(row);
    }
  }

  /**
   * Once at start, BEFORE emptyOldTrash(): local scratch notes older than 30
   * days in Recent move to 30-day Trash; clean closed local file links older
   * than 30 days forget their IndexedDB record and handle (never touching disk).
   * Records with `file.unwritten` are never auto-expired (§28).
   * @param {number} [now]
   */
  async function expireOldRecent(now = Date.now()) {
    const open = workspaces.openSet();
    let changed = false;
    /** @type {BufferRecord[]} */
    const puts = [];
    for (const record of [...buffers.values()]) {
      if (open.has(record.id)) continue;
      if (!isRecentExpired(record, now)) continue;
      if (record.kind === "file" && record.file) {
        await forget(record.id);
      } else {
        record.trashedAt = now;
        delete record.closedAt;
        liveDocs.delete(record.id);
        liveFirstLines.delete(record);
        plain.delete(record.id);
        puts.push({ ...record });
      }
      changed = true;
    }
    if (puts.length > 0) {
      await putBuffersBatch({ puts });
      for (const row of puts) postBuffer(row);
    }
    if (changed) emit("change");
  }

  /** Once at start: what has sat in the trash for thirty days goes for good. */
  async function emptyOldTrash(now = Date.now()) {
    const limit = now - TRASH_KEEP;
    /** @type {string[]} */
    const deletes = [];
    for (const record of trashed()) {
      if ((record.trashedAt ?? 0) >= limit) continue;
      // Do not forget a record whose tombstone still waits to push offline:
      // wipe its local body from Trash and keep the hidden tombstone queued.
      if (record.sync?.tombstone) {
        await hidePendingDelete(record);
      } else if (record.file || record.trashedFile?.handleId) {
        await forget(record.id);
      } else {
        buffers.delete(record.id);
        liveDocs.delete(record.id);
        liveFirstLines.delete(record);
        plain.delete(record.id);
        deletes.push(record.id);
      }
    }
    if (deletes.length > 0) {
      await putBuffersBatch({ deletes });
      for (const id of deletes) post("buffer-deleted", { id });
      emit("change");
    }
    void pruneOrphanBlobs(buffers.values()).catch(() => {});
  }

  /**
   * Mark a record for the next push. A no-op for a local-only record, which is
   * why every writer can call it without asking whether sync is on.
   *
   * Content edits do NOT go through here: they are marked after the codec, in
   * encodeForRecord, so a push always reads the ciphertext that matches the
   * revision it claims (architecture.md §13.4). This is for the metadata
   * writers, whose value is already in the record when they call it.
   * @param {BufferRecord} record
   */
  function markDirty(record) {
    if (record.sync) {
      record.sync.dirty = true;
      // Every caller here records a real metadata or disk edit, so a pending
      // member re-encryption is no longer the only unsent change.
      delete record.sync.rewrap;
    }
  }

  /**
   * Write a record the user never opens: the keyring and the shared settings.
   * It goes into the Map and into IndexedDB like any other, but nothing
   * activates it and no debounce owns it, because no editor is ever attached
   * to it.
   * @param {BufferRecord} record
   */
  async function putSystemRecord(record) {
    buffers.set(record.id, record);
    await persist({ ...record });
    emitSystem(record);
    emit("change");
    return record;
  }

  /**
   * One event for a write here, for a pull, and for a write in another
   * window (architecture.md §13.3). The keyring follows "system" through
   * main.js (setContent), for device names only: who reads a note comes from
   * the space logs (§27). The settings have an event of their own, so a new
   * word does not make every keyring listener run.
   * @param {BufferRecord} record
   */
  function emitSystem(record) {
    emit(record.kind === "keyring" ? "system" : "shared-settings", { id: record.id });
  }

  /** The hidden keyring record, or undefined before setup. */
  function keyringRecord() {
    return buffers.get(KEYRING_ID);
  }

  /**
   * The settings that all devices share (model/spellsettings.js). Empty
   * settings before the first change.
   * @returns {import("./spellsettings.js").SpellSettings}
   */
  function sharedSettings() {
    return readSettings(buffers.get(SETTINGS_ID)?.content);
  }

  /**
   * Store new shared settings. Every window may call this: the record has no
   * owner, like the keyring, and the other windows get it through persist().
   * @param {import("./spellsettings.js").SpellSettings} settings
   */
  async function writeSharedSettings(settings) {
    const previous = buffers.get(SETTINGS_ID);
    const now = Date.now();
    /** @type {BufferRecord} */
    const record = {
      id: SETTINGS_ID,
      kind: "shared-settings",
      createdAt: now,
      ...previous,
      content: JSON.stringify(settings),
      updatedAt: now,
    };
    // Dirty when synced, so the other devices get the change. The "change"
    // event of putSystemRecord arms the push (sync/client.js, start).
    if (record.sync) record.sync = { ...record.sync, dirty: true };
    await putSystemRecord(record);
  }

  /**
   * The codec stage of the write pipeline (architecture.md §1). It runs here,
   * inside the debounce, and not per keystroke: age is fast, but encrypting
   * every character would still be work nobody asked for.
   *
   * Returns false when the save must be skipped. That happens when the keyring
   * locked between the keystroke and this step: writing then is impossible,
   * and the text is still in the editor state until the lock event drops it.
   * @param {BufferRecord} record @returns {Promise<boolean>}
   */
  async function encodeForRecord(record) {
    materialize(record.id);
    // If an external tool wrote plain text into a synced `.age` file,
    // takeDisk() cleared `record.enc`. Re-establish encryption on the next save
    // once unlocked so the `.age` file returns to ciphertext on disk.
    if (!record.enc && record.sync && wantsEncryptedDisk(record)) {
      if (!keyring.isUnlocked) {
        if (!encodeSkipped.has(record.id)) {
          encodeSkipped.add(record.id);
          console.log("[vrtti] save skipped, locked while saving .age file:", record.id);
        }
        return false;
      }
      plain.set(record.id, record.content ?? "");
      record.enc = codec.newEncMeta("space");
    }
    if (record.enc) {
      const text = plain.get(record.id);
      if (text === undefined || !keyring.isUnlocked) {
        if (!encodeSkipped.has(record.id)) {
          encodeSkipped.add(record.id);
          console.log("[vrtti] save skipped, locked while typing:", record.id);
        }
        return false;
      }
      record.content = await encodeFor(record, text);
      encodeSkipped.delete(record.id);
    } else if (record.sync) {
      record.firstLine = firstLineTitle(record.content ?? "");
    }
    // After the codec, never in updateContent: a push must always read the
    // ciphertext that matches the revision it claims (architecture.md §13.4).
    // A keystroke is a real change, so a pending re-encryption is one no more.
    if (record.sync) {
      record.sync.dirty = true;
      delete record.sync.rewrap;
    }
    return true;
  }

  /**
   * Encrypt a text for a record, as its `enc` says, and keep what the record
   * learns from it (architecture.md §27): the log position a "space" note is
   * encrypted for, and the first line, which is the row's title while the
   * text is ciphertext. Throws for a "space" note whose members this device
   * does not know: a guess would lock the other members out.
   * @param {BufferRecord} record @param {string} text @returns {Promise<string>}
   */
  async function encodeFor(record, text) {
    if (!record.enc) return text;
    const space = record.sync?.space;
    const isSpace = record.enc.preset === "space";
    // Read together, before the await: a log pull during the encryption must
    // not stamp a position the recipients did not come from.
    const members = isSpace && space ? spaces.recipients(space) : undefined;
    const seq = isSpace && space ? spaces.logSeq(space) : undefined;
    const content = await codec.encode(text, record.enc, keyring, members);
    if (isSpace) record.enc = { ...record.enc, spaceSeq: seq };
    record.firstLine = firstLineTitle(text);
    return content;
  }

  /**
   * The plain text of an encrypted record, from memory or by a decode;
   * undefined when this device cannot read it.
   * @param {BufferRecord} record @param {string} [content] The encoded body.
   * @returns {Promise<string | undefined>}
   */
  async function plainOf(record, content) {
    materialize(record.id);
    if (content === undefined) content = record.content;
    const cached = plain.get(record.id);
    if (cached !== undefined) return cached;
    if (typeof content !== "string") return undefined;
    try {
      return await codec.decode(content, record.enc, keyring);
    } catch {
      return undefined;
    }
  }

  /**
   * A note that leaves sync is a local note (architecture.md §27): a scratch
   * note with the preset "space" turns back into plain text, a file keeps
   * its `.age` name and is encrypted for this device. Nothing is persisted
   * here; the caller does that. A note this device cannot read keeps its
   * ciphertext, with the preset of a local note.
   * @param {BufferRecord} record
   */
  async function toLocal(record) {
    if (!record.enc || record.enc.preset !== "space") return;
    if (record.file) {
      const text = await plainOf(record, await body(record.id).catch(() => undefined));
      record.enc = codec.newEncMeta("this-device");
      if (text === undefined) return;
      record.content = await encodeFor(record, text);
      plain.set(record.id, text);
      await writeFileNow(record);
      return;
    }
    const text = await plainOf(record);
    if (text === undefined) {
      record.enc = codec.newEncMeta("this-device");
      return;
    }
    delete record.enc;
    delete record.firstLine;
    record.content = text;
    plain.delete(record.id);
  }

  /**
   * Make a record a synced one, encrypted for its space (architecture.md
   * §27): the server never gets plain text, also not for an empty note. Sets
   * `sync` and `enc` and encrypts the body; the caller persists. A file must
   * already be an `.age` file (the command asks first, and encrypt() renames
   * it); its body is written back here.
   * @param {BufferRecord} record @param {string} space
   */
  async function sealForSpace(record, space) {
    const encoded = buffers.has(record.id) ? await body(record.id) : record.content ?? "";
    const text = record.enc ? await plainOf(record, encoded) : encoded;
    if (text === undefined) throw new Error("sync: this note cannot be read here");
    // `text` is the newest typed text (plainOf reads the cache first), and
    // this function encodes it. A save timer firing during the encode below
    // would encode the half-set record on its own.
    dropTimers(record.id);
    const before = { sync: record.sync, enc: record.enc };
    record.sync = { rev: record.sync?.rev ?? 0, dirty: true, space };
    record.enc = codec.newEncMeta("space");
    try {
      record.content = await encodeFor(record, text);
    } catch (err) {
      if (before.sync) record.sync = before.sync;
      else delete record.sync;
      if (before.enc) record.enc = before.enc;
      else delete record.enc;
      // The typed text still waits for its save.
      if (buffers.has(record.id)) persistSoon(record.id);
      throw err;
    }
    plain.set(record.id, text);
    if (record.file) await writeFileNow(record);
  }

  /** @param {string} id */
  function persistSoon(id) {
    clearTimeout(saveTimers.get(id));
    saveTimers.set(
      id,
      setTimeout(() => {
        saveTimers.delete(id);
        void persistNow(id);
      }, SAVE_DELAY)
    );
  }

  /**
   * Save one buffer now. The save counts as open in `saving` until its write
   * stage ends, and a stage that gets no answer from the disk or from
   * IndexedDB never ends (architecture.md §30). activate() reads the count,
   * so the status bar keeps "…" for such a note after a switch to another
   * tab and back, and says "not saved yet" a few seconds later.
   * @param {string} id
   */
  async function persistNow(id) {
    saving.set(id, (saving.get(id) ?? 0) + 1);
    try {
      return await writeStage(id);
    } finally {
      const open = (saving.get(id) ?? 1) - 1;
      if (open > 0) saving.set(id, open);
      else saving.delete(id);
    }
  }

  /**
   * Create the first disk file for a newly typed note in a folder-backed space.
   * Starts as `yyyy-MM-dd-HH-mm.md` (or `.md.age`) with `needsFirstLineRename`
   * unless the cursor has already moved past line 1 or a title is set.
   * @param {BufferRecord} record
   * @param {{ includeSlug?: boolean }} [opts]
   */
  async function createSpaceFolderFile(record, { includeSlug = false } = {}) {
    const id = record.id;
    const space = spaceOf(record);
    const cfg = storageOf(space);
    const overrideForm = !record.spaceOverride?.place ? record.spaceOverride?.form : undefined;
    const wantEnc = overrideForm ? overrideForm === "enc" : cfg.mode === "folder-enc";
    const dir = await spaceDirHandle(space);
    if (!dir || !(await isDirectoryReachable(dir))) {
      throw new UnavailableError("missing", "space folder not reachable for " + space);
    }
    if (record.enc && !keyring.isUnlocked) {
      throw new UnavailableError("locked", "keyring locked");
    }
    const text = record.enc ? (plain.get(id) ?? (await plainOf(record))) : (record.content ?? "");
    if (text === undefined) {
      throw new UnavailableError("locked", "cannot read note text for space folder");
    }
    let diskContent = text;
    if (wantEnc) {
      if (!keyring.isUnlocked) throw new UnavailableError("locked", "keyring locked");
      if (!record.enc) record.enc = codec.newEncMeta("space");
      diskContent = await encodeFor(record, text);
      plain.set(id, text);
    } else {
      delete record.enc;
      plain.delete(id);
      record.firstLine = firstLineTitle(text);
    }
    const ext = wantEnc ? ".md.age" : ".md";
    const existingLower = await folderLowerNames(dir);
    const slugReady = includeSlug && Boolean(buildSlug({ title: record.title, text }));
    const fileName = pickSpaceFileName({
      createdAt: record.createdAt,
      title: record.title,
      text,
      ext,
      existingLower,
      includeSlug: slugReady,
    });
    const handle = await fileIn(dir, fileName);
    const written = await writeFile(handle, diskContent);
    const mtime = typeof written?.mtime === "number" ? written.mtime : await lastModified(handle);
    await linkFile(record, handle);
    if (record.file) {
      record.file.mtime = mtime;
      record.file.spaceManaged = true;
      if (!slugReady) record.file.needsFirstLineRename = true;
    }
    if (slugReady) line1Exited.delete(id);
    if (record.langSource !== "user") {
      record.lang = detectFromName(fileName);
      record.langSource = "auto";
    }
    record.content = diskContent;
    if (record.files?.length) {
      await syncSpaceAttachmentsDir(dir, stemOfSpaceFile(fileName), record.files, {
        encrypted: wantEnc,
      }).catch((err) => console.log("[vrtti] writing space attachments failed:", id, err));
    }
    if (record.sync) {
      record.sync.dirty = true;
      delete record.sync.rewrap;
    }
    await persist({ ...record });
    if (!slugReady && line1Exited.has(id)) {
      await maybeRenameFromFirstLine(id).catch((err) =>
        console.log("[vrtti] deferred first-line rename skipped:", id, err)
      );
    }
    if (id === activeId && !saveTimers.has(id)) emit("save", { status: "saved" });
    emit("change");
    return true;
  }

  /**
   * Perform the one-time rename from `yyyy-MM-dd-HH-mm.md` to
   * `yyyy-MM-dd-HH-mm-slug.md` once line 1 has text (triggered on first cursor
   * exit from line 1 or on first close). Serialized via `runFileOp`.
   * @param {string} id
   */
  async function maybeRenameFromFirstLine(id) {
    const record = buffers.get(id);
    if (!record || !record.file?.spaceManaged || !record.file.needsFirstLineRename) return false;
    materialize(id);
    const text = record.enc
      ? (plain.get(id) ?? (await plainOf(record, await body(id).catch(() => undefined))))
      : (typeof record.content === "string" ? record.content : await body(id).catch(() => ""));
    const slug = buildSlug({ title: record.title, text: text ?? "" });
    if (!slug) {
      line1Exited.delete(id);
      return false;
    }
    const handle = handleFor(record);
    const dir = await spaceDirHandle(spaceOf(record));
    if (!handle || !dir) return false;
    if (!(await isDirectoryReachable(dir))) return false;
    const ext = wantsEncryptedDisk(record) ? ".md.age" : ".md";
    const existingLower = await folderLowerNames(dir, record.file.name);
    const nextName = pickSpaceFileName({
      createdAt: record.createdAt,
      title: record.title,
      text: text ?? "",
      ext,
      existingLower,
      includeSlug: true,
    });
    if (nextName !== record.file.name) {
      await moveFile(record, handle, nextName);
    }
    delete record.file.needsFirstLineRename;
    line1Exited.delete(id);
    await persist({ ...record });
    emit("change");
    return true;
  }

  /**
   * Called by editor.js when the main cursor leaves line 1 (`prevLine === 1 &&
   * headLine > 1`). Schedules the one-time first-line rename behind any
   * in-flight writeStage for this buffer.
   * @param {string} id
   */
  function notifyLine1Exit(id) {
    const record = buffers.get(id);
    if (!record) return;
    const live = liveDocs.get(id);
    const line1 = live
      ? live.line(1).text
      : (
          plain.get(id) ?? (record.enc ? (record.firstLine ?? "") : (record.content ?? ""))
        ).split(/\r?\n/, 1)[0];
    if (!buildSlug({ title: record.title, text: line1 })) return;
    if (!record.file && needsSpaceFolderCreation(record)) {
      line1Exited.add(id);
      return;
    }
    if (record.file?.spaceManaged && record.file.needsFirstLineRename) {
      line1Exited.add(id);
      void runFileOp(id, () =>
        maybeRenameFromFirstLine(id).catch((err) =>
          console.log("[vrtti] first-line rename skipped:", id, err)
        )
      );
    }
  }

  /**
   * Shared placement helper for space notes across remote pulls, Sync to space,
   * sync.all, Move to space, Follow space, bulk space storage conversions, and
   * Restore/revival. Moves or converts `record` into `space`'s current storage
   * mode (`app`, `folder-plain`, or `folder-enc`) and clears `spaceOverride`.
   *
   * @param {BufferRecord} record
   * @param {{
   *   space?: string,
   *   text?: string,
   *   wireCiphertext?: string,
   *   existingLower?: Set<string>,
   *   persistRecord?: boolean,
   *   keepOldFile?: boolean,
   *   sameFolderSwitch?: boolean,
   *   preserveName?: boolean,
   *   forcePlaintextDirty?: boolean,
   *   targetForm?: "plain" | "enc",
   *   keepFormOverride?: boolean,
   *   dropIfClosed?: boolean,
   * }} [opts]
   */
  async function placeInSpace(record, opts = {}) {
    const id = record.id;
    const space = opts.space ?? spaceOf(record);
    const cfg = storageOf(space);
    const persistRecord = opts.persistRecord !== false;
    materialize(id);

    const oldFile = record.file;
    const oldHandle = handleFor(record);
    const oldEncrypted = wantsEncryptedDisk(record);
    const oldSpace = opts.prevSpace ?? (record.sync ? spaceOf(record) : space);
    const oldDir = oldFile?.spaceManaged ? await spaceDirHandle(oldSpace) : null;
    const oldStem = oldFile?.spaceManaged ? stemOfSpaceFile(oldFile.name) : null;
    // Before switching storage mode or moving folders, seal any attachments from
    // the old `<stem>/` folder back into IndexedDB so nothing is lost on disk delete.
    if (oldDir && oldStem && record.files?.length) {
      await sealSpaceAttachmentsToIdb(oldDir, oldStem, record.files, {
        encrypted: oldEncrypted,
        onServer: Boolean(record.sync && record.sync.rev > 0),
      }).catch((err) => console.log("[vrtti] sealing old space attachments failed:", id, err));
    }

    if (cfg.mode === "app") {
      // Target: encrypted in IndexedDB, no disk file.
      let ciphertext = opts.wireCiphertext;
      let decoded = opts.text;
      if (ciphertext === undefined) {
        if (record.enc && record.enc.preset === "space" && record.sync?.space === space && !opts.forcePlaintextDirty) {
          ciphertext = buffers.has(id) ? await body(id) : (record.content ?? "");
          if (decoded === undefined && plain.has(id)) decoded = plain.get(id);
        } else {
          if (decoded === undefined) {
            const raw = buffers.has(id) ? await body(id) : (record.content ?? "");
            decoded = record.enc ? await plainOf(record, raw) : raw;
          }
          if (decoded === undefined) {
            // Unreadable courier note: keep existing ciphertext if we have it.
            if (record.enc) {
              ciphertext = buffers.has(id) ? await body(id) : (record.content ?? "");
            } else {
              throw new Error("placeInSpace: cannot read note");
            }
          } else {
            if (!keyring.isUnlocked) throw new UnavailableError("locked", "keyring locked");
            const prevSeq = wireSpaceSeq(record);
            const nextEnc = codec.newEncMeta("space");
            const probe = { ...record, enc: nextEnc, sync: { ...(record.sync ?? { rev: 0, dirty: false }), space } };
            ciphertext = await encodeFor(probe, decoded);
            record.enc = probe.enc;
            record.firstLine = probe.firstLine;
            if (!record.enc.spaceSeq && prevSeq) record.enc.spaceSeq = prevSeq;
          }
        }
      } else if (!record.enc) {
        record.enc = { v: 1, preset: "space", spaceSeq: wireSpaceSeq(record) };
      }
      if (oldFile) {
        if (!opts.keepOldFile && oldFile.spaceManaged && oldHandle) {
          await removeFile(oldHandle).catch((err) => {
            if (err?.name !== "NotFoundError") {
              console.log("[vrtti] removing old space file failed:", oldFile.name, err);
            }
          });
          if (oldDir && oldStem) {
            await removeEntry(oldDir, oldStem, { recursive: true, ignoreMissing: true }).catch(() => {});
          }
        }
        handles.delete(oldFile.handleId);
        needsPermission.delete(oldFile.handleId);
        await deleteHandle(oldFile.handleId);
        post("file-handle", { kind: "delete", id: oldFile.handleId });
        delete record.file;
        if (record.files?.length) {
          for (const entry of record.files) delete entry.diskName;
        }
      }
      record.kind = "scratch";
      record.content = ciphertext ?? "";
      delete record.spaceOverride;
      if (decoded !== undefined && isMyTab(id)) plain.set(id, decoded);
      else if (!isMyTab(id)) plain.delete(id);
      if (record.sync) delete record.sync.spaceSeq;
      if (persistRecord) await persist({ ...record });
      return record;
    }

    // Target: desktop space folder ("folder-plain" or "folder-enc").
    const wantEnc = opts.targetForm ? opts.targetForm === "enc" : cfg.mode === "folder-enc";
    const applyFormOverride = () => {
      if (opts.keepFormOverride && opts.targetForm && (cfg.mode === "folder-enc") !== wantEnc) {
        record.spaceOverride = { form: opts.targetForm };
      } else {
        delete record.spaceOverride;
      }
    };
    const shouldDropClosed = opts.dropIfClosed ?? true;
    const ext = wantEnc ? ".md.age" : ".md";
    const dir = await spaceDirHandle(space);
    if (!dir || !(await isDirectoryReachable(dir))) {
      throw new UnavailableError("missing", "space folder not reachable for " + space);
    }

    // Resolve plaintext and/or ciphertext needed for the target disk form.
    let decoded = opts.text;
    let ciphertext = opts.wireCiphertext;
    const prevSpaceSeq = wireSpaceSeq(record);

    if (wantEnc) {
      if (
        ciphertext === undefined &&
        record.enc &&
        record.enc.preset === "space" &&
        record.sync?.space === space &&
        !opts.forcePlaintextDirty
      ) {
        const raw = buffers.has(id) ? await body(id) : (record.content ?? "");
        if (age.isArmored(raw)) ciphertext = raw;
      }
      if (decoded === undefined && (ciphertext === undefined || !oldFile?.spaceManaged || !opts.preserveName)) {
        const raw = ciphertext ?? (buffers.has(id) ? await body(id) : (record.content ?? ""));
        decoded = record.enc ? await plainOf(record, raw) : raw;
      }
      if (ciphertext === undefined) {
        if (decoded === undefined) throw new Error("placeInSpace: cannot read note for encryption");
        if (!keyring.isUnlocked) throw new UnavailableError("locked", "keyring locked");
        const probe = {
          ...record,
          enc: codec.newEncMeta("space"),
          sync: { ...(record.sync ?? { rev: 0, dirty: false }), space },
        };
        ciphertext = await encodeFor(probe, decoded);
        record.enc = probe.enc;
        record.firstLine = probe.firstLine;
      } else if (!record.enc) {
        record.enc = { v: 1, preset: "space", spaceSeq: prevSpaceSeq };
      }
      if (decoded !== undefined) record.firstLine = firstLineTitle(decoded);
    } else {
      // Target is plain UTF-8 `.md`: must have readable plaintext.
      if (decoded === undefined) {
        const raw = ciphertext ?? (buffers.has(id) ? await body(id) : (record.content ?? ""));
        decoded = record.enc ? await plainOf(record, raw) : raw;
      }
      if (decoded === undefined) {
        throw new codec.LockedError("cannot decrypt note for plain space folder");
      }
    }

    const diskContent = wantEnc ? /** @type {string} */ (ciphertext) : /** @type {string} */ (decoded);

    // Same-folder plain <-> encrypted conversion rewrites and renames in place
    // so existing filenames keep their stem.
    if (opts.sameFolderSwitch && oldFile?.spaceManaged && oldHandle && canRenameFile(record)) {
      const existingLower = opts.existingLower ?? (await folderLowerNames(dir, oldFile.name));
      existingLower.delete(oldFile.name.toLowerCase());
      const preferredStem = stemOfSpaceFile(oldFile.name);
      const nextName = pickSpaceFileName({
        createdAt: record.createdAt,
        title: record.title,
        text: decoded ?? record.firstLine ?? "",
        ext,
        existingLower,
        preferredStem,
      });
      if (wantEnc) {
        const previousName = oldFile.name;
        if (nextName !== previousName) await moveFile(record, oldHandle, nextName);
        try {
          const written = await writeFile(oldHandle, diskContent);
          record.file.mtime =
            typeof written?.mtime === "number" ? written.mtime : await lastModified(oldHandle);
        } catch (err) {
          if (nextName !== previousName) await moveFile(record, oldHandle, previousName).catch(() => {});
          throw err;
        }
        if (decoded !== undefined && isMyTab(id)) plain.set(id, decoded);
        else if (!isMyTab(id)) plain.delete(id);
        if (record.sync) delete record.sync.spaceSeq;
      } else {
        const written = await writeFile(oldHandle, diskContent);
        record.file.mtime =
          typeof written?.mtime === "number" ? written.mtime : await lastModified(oldHandle);
        if (nextName !== oldFile.name) await moveFile(record, oldHandle, nextName);
        delete record.enc;
        plain.delete(id);
        if (record.sync) {
          if (prevSpaceSeq !== undefined) record.sync.spaceSeq = prevSpaceSeq;
          else delete record.sync.spaceSeq;
        }
        record.firstLine = firstLineTitle(diskContent);
      }
      delete record.file.unwritten;
      applyFormOverride();
      record.content = diskContent;
      if (record.files?.length) {
        // Rewrite `<stem>/` in the target disk form (plain <-> encrypted).
        const nextStem = stemOfSpaceFile(record.file.name);
        await syncSpaceAttachmentsDir(dir, nextStem, record.files, { encrypted: wantEnc }).catch(
          (err) => console.log("[vrtti] converting space attachments failed:", id, err)
        );
      }
      if (persistRecord) await persist({ ...record });
      if (shouldDropClosed && !isMyTab(id)) dropBody(record);
      return record;
    }

    // Write a new file in `dir`, then link it and remove any old space-managed file.
    const existingLower = opts.existingLower ?? (await folderLowerNames(dir));
    const preferredStem =
      opts.preserveName && oldFile?.spaceManaged ? stemOfSpaceFile(oldFile.name) : undefined;
    const fileName = pickSpaceFileName({
      createdAt: record.createdAt,
      title: record.title,
      text: decoded ?? record.firstLine ?? "",
      ext,
      existingLower,
      includeSlug: true,
      preferredStem,
    });
    const newHandle = await fileIn(dir, fileName);
    const written = await writeFile(newHandle, diskContent);
    const mtime = typeof written?.mtime === "number" ? written.mtime : await lastModified(newHandle);

    await linkFile(record, newHandle);
    if (record.file) {
      record.file.mtime = mtime;
      record.file.spaceManaged = true;
    }
    if (record.files?.length) {
      await syncSpaceAttachmentsDir(dir, stemOfSpaceFile(fileName), record.files, {
        encrypted: wantEnc,
      }).catch((err) => console.log("[vrtti] writing space attachments failed:", id, err));
    }
    if (oldFile && oldHandle && canRemoveFile(oldHandle) && !opts.keepOldFile) {
      const same = await sameEntry(oldHandle, newHandle);
      if (!same) {
        await removeFile(oldHandle).catch((err) => {
          if (err?.name !== "NotFoundError") {
            console.log("[vrtti] removing old file failed:", oldFile.name, err);
          }
        });
        if (oldDir && oldStem) {
          const sameFolder = await sameEntry(oldDir, dir);
          if (!sameFolder || oldStem !== stemOfSpaceFile(fileName)) {
            await removeEntry(oldDir, oldStem, { recursive: true, ignoreMissing: true }).catch(() => {});
          }
        }
      }
    }
    if (wantEnc) {
      if (decoded !== undefined && isMyTab(id)) plain.set(id, decoded);
      else if (!isMyTab(id)) plain.delete(id);
      if (record.sync) delete record.sync.spaceSeq;
    } else {
      delete record.enc;
      plain.delete(id);
      if (record.sync) {
        if (prevSpaceSeq !== undefined) record.sync.spaceSeq = prevSpaceSeq;
        else delete record.sync.spaceSeq;
      }
      record.firstLine = firstLineTitle(diskContent);
    }
    applyFormOverride();
    if (record.langSource !== "user") {
      record.lang = detectFromName(fileName);
      record.langSource = "auto";
    }
    record.content = diskContent;
    if (persistRecord) await persist({ ...record });
    if (shouldDropClosed && !isMyTab(id)) dropBody(record);
    return record;
  }

  /**
   * Whether any live space-managed note in `space` is PIN-locked.
   * When `plainOnly` is true, checks only notes that will sit as plain disk
   * files (either `folder-plain` notes without `{ form: "enc" }` or
   * `{ form: "plain" }` overrides in `folder-enc`).
   * @param {string} space
   * @param {{ plainOnly?: boolean }} [opts]
   */
  function hasPinInSpace(space, { plainOnly = false } = {}) {
    const mode = storageOf(space).mode;
    for (const record of buffers.values()) {
      if (
        isDocument(record) &&
        record.sync &&
        !record.trashedAt &&
        !record.sync.tombstone &&
        spaceOf(record) === space &&
        !record.spaceOverride?.place &&
        record.pin
      ) {
        if (plainOnly) {
          const effectivePlain =
            record.spaceOverride?.form === "plain" ||
            (mode === "folder-plain" && record.spaceOverride?.form !== "enc");
          if (!effectivePlain) continue;
        }
        return true;
      }
    }
    return false;
  }

  /**
   * Bulk-convert every non-overridden note in `space` after a storage mode or
   * folder path change. Flushes sibling windows first so no debounced edits are
   * missed, and skips unreadable courier notes cleanly.
   * @param {string} space
   * @param {{
   *   prev: { mode: string, handleId?: string },
   *   next: { mode: string, handleId?: string },
   *   moveFiles?: boolean,
   *   preserveNames?: boolean,
   * }} opts
   */
  async function convertSpaceStorage(space, { prev, next, moveFiles = true, preserveNames = false }) {
    await flushAllWindows();
    // Refresh spaceDirs cache in case a new folder handle was just written.
    if (next.handleId) spaceDirs.delete(next.handleId);
    const sameFolderSwitch = Boolean(
      prev.handleId && next.handleId && prev.handleId === next.handleId && prev.mode !== next.mode
    );
    /** @type {Set<string> | undefined} */
    let existingLower;
    if (next.mode !== "app") {
      const dir = await spaceDirHandle(space);
      if (!dir || !(await isDirectoryReachable(dir))) {
        throw new UnavailableError("missing", "space folder is not reachable");
      }
      existingLower = await folderLowerNames(dir);
    }

    let converted = 0;
    let skipped = 0;
    for (const record of [...buffers.values()]) {
      if (
        !isDocument(record) ||
        !record.sync ||
        record.trashedAt ||
        record.sync.tombstone ||
        spaceOf(record) !== space
      ) {
        continue;
      }
      if (record.spaceOverride?.place === "custom-file") continue;
      if (record.spaceOverride?.place === "app") {
        if (next.mode === "app") {
          delete record.spaceOverride;
          await persist({ ...record });
        }
        continue;
      }
      const overrideForm = !record.spaceOverride?.place ? record.spaceOverride?.form : undefined;
      if (
        overrideForm &&
        sameFolderSwitch &&
        record.file?.spaceManaged &&
        overrideForm === (next.mode === "folder-enc" ? "enc" : "plain")
      ) {
        // The file already sits in this folder in the space's new default form;
        // drop the now-redundant form override without rewriting the file.
        delete record.spaceOverride;
        await persist({ ...record });
        converted++;
        continue;
      }
      const preserveForm = Boolean(overrideForm && prev.mode === next.mode && next.mode !== "app");
      // Untouched empty rev-0 notes stay in memory with no disk file; adjust
      // their in-memory encryption form to match the target mode.
      if (!record.file && record.sync.rev === 0 && isEmpty(record)) {
        if (next.mode === "folder-plain") {
          delete record.enc;
          plain.delete(record.id);
          record.content = "";
          record.firstLine = "";
          await persist({ ...record });
        } else if (!record.enc && keyring.isUnlocked) {
          await sealForSpace(record, space).catch(() => {});
          if (record.sync) record.sync.dirty = false;
          await persist({ ...record });
        }
        continue;
      }
      try {
        await placeInSpace(record, {
          space,
          existingLower,
          keepOldFile: !moveFiles,
          sameFolderSwitch,
          preserveName: preserveNames,
          targetForm: preserveForm ? overrideForm : undefined,
          keepFormOverride: preserveForm,
        });
        converted++;
      } catch (err) {
        skipped++;
        console.log("[vrtti] space storage conversion skipped note:", record.id, err);
      }
    }
    emit("change");
    return { converted, skipped };
  }

  /**
   * Reset a note's per-note override so it follows its space's current storage
   * place and disk form.
   * @param {string} id
   */
  async function followSpace(id) {
    const record = buffers.get(id);
    if (!record || !record.sync || isSystemRecord(record) || record.trashedAt) return false;
    const pending = saveTimers.has(id);
    dropTimers(id);
    if (pending) await persistNow(id);
    const space = spaceOf(record);
    const cfg = storageOf(space);
    if (record.file?.spaceManaged && cfg.mode === "folder-plain" && record.enc) {
      await decrypt(id);
      return true;
    }
    if (record.file?.spaceManaged && cfg.mode === "folder-enc" && !record.enc) {
      await encrypt(id, "space");
      return true;
    }
    // Moving back into a space folder (`cfg.mode !== "app"`) deletes the old
    // custom or space file after the space-folder write succeeds; an app-only
    // space has no target file on disk, so it leaves any custom file untouched.
    await placeInSpace(record, {
      space,
      keepOldFile: cfg.mode === "app",
    });
    if (!isMyTab(id)) dropBody(record);
    emit("change");
    return true;
  }

  /**
   * The one write stage (architecture.md §1, §23): encode, write the body to
   * where it lives, put the index row. For a file-backed record the body is
   * the file, and the row goes without `content` (persist strips it). Returns
   * false when nothing reached storage: the keyring locked, or the file write
   * failed (the row then holds the text as `file.unwritten`), or the file
   * changed on disk and won.
   * @param {string} id
   */
  async function writeStage(id) {
    return runFileOp(id, async () => {
      const record = buffers.get(id);
      if (!record) return false;
      materialize(id);
      // Unwritten note in a folder-backed space: create its disk file on the
      // first non-empty edit (never on an untouched empty note).
      if (needsSpaceFolderCreation(record)) {
        if (isEmpty(record)) {
          if (id === activeId && !saveTimers.has(id)) emit("save", { status: "saved" });
          return true;
        }
        try {
          return await createSpaceFolderFile(record, {
            includeSlug: line1Exited.has(id) || Boolean(record.title),
          });
        } catch (err) {
          // Unmounted/unreachable space folder: fall back to keeping the edit
          // encrypted in IndexedDB so nothing is lost while the folder is away.
          // Never write plaintext to IndexedDB when the keyring locked mid-edit.
          if (err instanceof UnavailableError) {
            if (err.reason === "locked" || !keyring.isUnlocked) {
              if (id === activeId && !saveTimers.has(id)) emit("save", { status: "locked" });
              return false;
            }
            console.log("[vrtti] space folder unreachable on first write; keeping in app:", id, err);
            if (!record.enc) {
              await sealForSpace(record, spaceOf(record)).catch(() => {});
              if (!record.enc) {
                if (id === activeId && !saveTimers.has(id)) emit("save", { status: "locked" });
                return false;
              }
            } else if (!(await encodeForRecord(record))) {
              if (id === activeId && !saveTimers.has(id)) emit("save", { status: "locked" });
              return false;
            }
            await persist({ ...record });
            if (id === activeId && !saveTimers.has(id)) emit("save", { status: "saved" });
            return false;
          }
          throw err;
        }
      }
      // A file body this window never read has nothing to write. Only a
      // Ctrl+S on a "File not available" placeholder gets here.
      if (record.file && typeof record.content !== "string") return false;
      if (!(await encodeForRecord(record))) {
        // Say so, or the indicator hangs at "…": nothing more happens for
        // this buffer until the keyring is unlocked again.
        if (id === activeId && !saveTimers.has(id)) emit("save", { status: "locked" });
        return false;
      }
      // writeBody reports its own status: the file write is the one that
      // matters for a file-backed doc, and a failure must not read "saved".
      const written = record.file ? await writeBody(record) : true;
      await persist({ ...record });
      // Only claim "saved" if no newer keystroke started another debounce.
      if (!record.file && id === activeId && !saveTimers.has(id)) {
        emit("save", { status: "saved" });
      }
      return written;
    });
  }

  /**
   * Ctrl+S (desktop-wrapper-tauri-vs-wails.md §11): the debounce, now. An
   * autosaving editor has nothing else to save. A buffer without a disk file
   * lands in IndexedDB and reports "saved"; the caller decides whether that
   * case should open the file picker instead.
   * @param {string} id
   */
  async function saveNow(id) {
    if (!buffers.has(id)) return;
    if (largeHooks?.has(id)) {
      await largeHooks.save(id);
      return;
    }
    dropTimers(id);
    await persistNow(id);
  }

  /** Every save still in its debounce (and any in-flight file op), now. */
  async function flushAll() {
    for (const id of [...saveTimers.keys()]) await saveNow(id);
    if (largeHooks) {
      for (const id of largeHooks.allIds()) {
        if (largeHooks.isDirty(id)) await largeHooks.save(id).catch(() => {});
      }
    }
    if (fileOps.size > 0) await Promise.all([...fileOps.values()].map((p) => p.catch(() => {})));
  }

  /**
   * Cancel the persist debounce of a buffer. For a caller that is about to
   * write the record and the file itself: a timer firing in between would put
   * the text the record held a moment ago back on disk.
   * @param {string} id
   */
  function dropTimers(id) {
    clearTimeout(saveTimers.get(id));
    saveTimers.delete(id);
  }

  /** @param {BufferRecord} [record] @returns {any} */
  function handleFor(record) {
    if (!record || record.kind !== "file" || !record.file) return null;
    return handles.get(record.file.handleId) || null;
  }

  /**
   * Set or clear the reconnect marker for one file, and only for a real
   * permission gap: the marker's click can grant a permission and nothing
   * else, so a write that failed for another reason must not raise it.
   * @param {BufferRecord} record
   * @param {any} [err] The failure that prompted the check, when there was one.
   */
  async function refreshPermissionFlag(record, err) {
    const handle = handleFor(record);
    if (!record.file || !handle) return;
    const handleId = record.file.handleId;
    // The disk error behind a failed read, which is what this rule reads.
    if (err instanceof UnavailableError) err = err.cause;
    // A native handle is always granted (the root record is the grant). Its
    // one failure is a file that moved or vanished, which Rust answers with
    // notFound; that gets the same reconnect marker, and the click re-picks
    // the file (architecture.md §17).
    const granted = isNativeHandle(handle)
      ? !(err && err.name === "NotFoundError")
      : (await permissionState(handle, "readwrite").catch(() => "granted")) ===
        "granted";
    if (granted === !needsPermission.has(handleId)) return; // already right
    if (granted) needsPermission.delete(handleId);
    else needsPermission.add(handleId);
    emit("change");
  }

  /**
   * Read a file-backed body (architecture.md §23). Every failure becomes an
   * UnavailableError with a reason the editor can show, and the row gets its
   * reconnect marker where a click can help.
   * @param {BufferRecord} record
   * @returns {Promise<{content: string, mtime: number, enc?: import("../storage/idb.js").EncMeta}>}
   */
  async function readBody(record) {
    const handle = handleFor(record);
    const name = record.file ? record.file.name : record.id;
    if (!record.file || !handle) throw new UnavailableError("missing", "no handle for " + name);
    try {
      const { content, lastModified, enc } = await readFileForRecord(handle, record.file.name);
      return { content, mtime: lastModified, enc };
    } catch (err) {
      if (err && err.name === "NotAllowedError") {
        if (!needsPermission.has(record.file.handleId)) {
          needsPermission.add(record.file.handleId);
          emit("change");
        }
        throw new UnavailableError("permission", name + ": permission needed", err);
      }
      await refreshPermissionFlag(record, err);
      const missing = err && (err.name === "NotFoundError" || err.code === "notFound");
      throw new UnavailableError(missing ? "missing" : "error", name + ": " + err, err);
    }
  }

  /**
   * A body read from the file becomes this record's working copy. The file
   * decides whether the doc is encrypted (a `.age` file replaced by plain
   * text on disk stops being encrypted, and the other way round), but not the
   * preset: the file cannot say "this-device", so a record that already knows
   * its preset keeps it.
   * @param {BufferRecord} record
   * @param {{content: string, mtime: number, enc?: import("../storage/idb.js").EncMeta}} disk
   */
  function takeDisk(record, disk) {
    record.content = disk.content;
    if (!disk.enc) {
      delete record.enc;
      if (record.sync) record.firstLine = firstLineTitle(disk.content);
    } else if (!record.enc) {
      record.enc = disk.enc;
    }
    // The old decoded text belongs to the old ciphertext.
    liveDocs.delete(record.id);
    liveFirstLines.delete(record);
    plain.delete(record.id);
    if (record.file) {
      record.file.mtime = disk.mtime;
      // The body is the file again; a text the file never took went to a
      // conflict copy before any caller got here.
      delete record.file.unwritten;
    }
  }

  /**
   * The pre-write check (architecture.md §23): stat the file before a write.
   * null means write: the stamp is the one this device last saw, or there is
   * nothing to compare against yet (`mtime` unknown after the v5 migration).
   * Otherwise the file holds text this device never saw, and the caller's own
   * rule decides what wins. Throws when the file cannot be reached.
   * @param {BufferRecord} record @param {any} handle
   * @param {number | undefined} [expected] The stamp of the caller's read.
   */
  async function movedOnDisk(record, handle, expected = record.file?.mtime) {
    const stat = await lastModified(handle);
    if (expected === undefined || stat === expected) return null;
    return readBody(record);
  }

  /**
   * Write a loaded file body, checked first (architecture.md §23). The
   * keystroke rule: when the file changed under us, the file wins. The local
   * text forks into a conflict copy, the buffer takes the file, and nothing
   * is written this round (§2). Returns true when the file holds the record's
   * text.
   * @param {BufferRecord} record @returns {Promise<boolean>}
   */
  async function writeBody(record) {
    const handle = handleFor(record);
    try {
      if (!record.file || !handle) {
        throw new UnavailableError("missing", "no handle for " + record.id);
      }
      // Native handles check `expectedMtime` and return the new `mtime` inside
      // one `disk_write` IPC call (keeping `sync_all()`). Browser FSA handles
      // have no atomic mtime-checked write, so they stat before and after.
      if (isNativeHandle(handle)) {
        try {
          const written = await writeFile(handle, record.content ?? "", {
            expectedMtime: record.file.mtime,
          });
          record.file.mtime =
            typeof written?.mtime === "number" ? written.mtime : await lastModified(handle);
          wrote(record);
          return true;
        } catch (err) {
          if (!err || /** @type {any} */ (err).code !== "conflict") throw err;
          const disk = await readBody(record);
          if (disk.content !== record.content) {
            await forkConflict(record);
            await replaceFromDisk(record.id, disk);
            return false;
          }
          // Same bytes (a touch): adopt the new stamp and write nothing.
          record.file.mtime = disk.mtime;
          wrote(record);
          return true;
        }
      }
      const disk = await movedOnDisk(record, handle);
      if (disk && disk.content !== record.content) {
        await forkConflict(record);
        await replaceFromDisk(record.id, disk);
        return false;
      }
      if (disk) {
        // Same bytes: a touch. Nothing to write; the new stamp stops this
        // file from looking changed on every write after it.
        record.file.mtime = disk.mtime;
        wrote(record);
        return true;
      }
    } catch (err) {
      await failWrite(record, err);
      return false;
    }
    return writeFileNow(record);
  }

  /**
   * The write half of writeBody, with no check: the pull and the re-wrap run
   * their own check first, each with its own rule (§23). A failure leaves the
   * text held in the record as `unwritten`, so nothing is lost.
   * @param {BufferRecord} record @returns {Promise<boolean>}
   */
  async function writeFileNow(record) {
    const handle = handleFor(record);
    try {
      if (!record.file || !handle) {
        throw new UnavailableError("missing", "no handle for " + record.id);
      }
      // A handle restored from IndexedDB can be back in the "prompt" state.
      // Asking here works when a gesture is still in flight; when it is not,
      // the row's reconnect marker gives the user a click that does work.
      if (!(await ensurePermission(handle, "readwrite"))) {
        throw new Error("permission not granted");
      }
      // record.content, always: this layer is byte-agnostic and an encrypted
      // record already holds age ciphertext. A `.age` file opened as binary
      // therefore comes back armored, which is still standard age and still
      // opens with the CLI (architecture.md §13.4).
      const written = await writeFile(handle, record.content ?? "");
      // Reuse the mtime `disk_write` returns on native handles; browser FSA
      // writables report none, so they stat once after close (§23).
      record.file.mtime =
        typeof written?.mtime === "number" ? written.mtime : await lastModified(handle);
      wrote(record);
      return true;
    } catch (err) {
      await failWrite(record, err);
      return false;
    }
  }

  /** The file holds the record's text: clear every failure mark. @param {BufferRecord} record */
  function wrote(record) {
    if (!record.file) return;
    const id = record.id;
    delete record.file.unwritten;
    needsPermission.delete(record.file.handleId);
    diskFailed.delete(id);
    // Clears a "disk write failed" left by an earlier attempt; without this
    // the failure would stay on screen until the next keystroke.
    if (id === activeId && !saveTimers.has(id)) emit("save", { status: "saved" });
    emit("change");
  }

  /**
   * A file write failed (a denied permission, a vanished file, a full disk).
   * The record keeps its text and is persisted with it (§23): `unwritten`
   * is what tells persist() to keep `content` in the row, and readers to take
   * it over the file, until the next write attempt lands.
   * @param {BufferRecord} record @param {any} err
   */
  async function failWrite(record, err) {
    if (!record.file) return;
    const id = record.id;
    record.file.unwritten = true;
    if (!diskFailed.has(id)) {
      // Once per buffer, not once per keystroke: a file that stays denied
      // would otherwise fill the console while the user keeps typing.
      diskFailed.add(id);
      console.log("[vrtti] disk write failed for", record.file.name, err);
    }
    if (id === activeId) emit("save", { status: "disk write failed" });
    await refreshPermissionFlag(record, err);
    // The row shows the reconnect marker for an unwritten record.
    emit("change");
  }

  /** @param {string} id */
  function activate(id) {
    if (!buffers.has(id)) return;
    if (id === activeId) {
      // Re-activating the buffer on screen is a no-op for a document, but it
      // is how a locked row asks for the unlock prompt again after a cancel.
      // previousId === id tells the editor "same buffer", so it parks nothing.
      emit("active", { id, previousId: id });
      return;
    }
    const previousId = activeId;
    activeId = id;
    // Persisted on the workspace record, so each window remembers its own.
    workspaces.setActive(id).catch((err) => console.log("[vrtti] active not saved", err));
    emit("active", { id, previousId });
    // The indicator belongs to the buffer on screen. Switching away from a
    // buffer that was still mid-debounce used to leave its "…" behind, because
    // the debounce only reports for the buffer that is active when it lands.
    // `saving` too: a save of this buffer that is still open (a disk call
    // with no answer) must not read "saved" after a switch away and back.
    emit("save", { status: saveTimers.has(id) || saving.has(id) ? "…" : "saved" });
  }

  /**
   * The encoded body of a record (architecture.md §23): ciphertext for an
   * encrypted doc, the text for any other. `record.content` when this window
   * holds it (a scratch record, a loaded tab, an `unwritten` one), else the
   * file. A read for one of this window's tabs stays as its working copy; a
   * read for anything else (Recent, another window's tab) keeps nothing, so
   * no second body builds up in memory. Never persists: a read changes no
   * stored fact except the stamp, which the next write carries anyway.
   * Rejects with UnavailableError when the file cannot be read.
   * @param {string} id
   * @returns {Promise<{content: string, mtime?: number, enc?: import("../storage/idb.js").EncMeta}>}
   *   `mtime` is the stamp this body matches, for a caller that writes the
   *   file back or pushes it; `enc` is the file's say for a body read fresh.
   */
  async function bodyOf(id) {
    const record = buffers.get(id);
    if (!record) return { content: "" };
    materialize(id);
    if (typeof record.content === "string") {
      return { content: record.content, mtime: record.file?.mtime, enc: record.enc };
    }
    if (!record.file) return { content: "" };
    const disk = await readBody(record);
    // Re-tested after the await: a second read that raced this one must not
    // replace a copy the user has typed into since.
    if (isMyTab(id) && typeof record.content !== "string") {
      takeDisk(record, disk);
      // The record's `enc` after takeDisk, not the file's: the file can only
      // say "encrypted", and the preset the record knows stays (§23).
      return { ...disk, enc: record.enc };
    }
    return disk;
  }

  /** The encoded body, as a string. @param {string} id @returns {Promise<string>} */
  async function body(id) {
    return (await bodyOf(id)).content;
  }

  /**
   * The editor text of a buffer.
   *
   * A string for a loaded plaintext doc and for an encrypted one whose text
   * is already decoded; a Promise when a file read or a decode really has to
   * run. The split is deliberate: the loaded plaintext path is most switches,
   * and awaiting it would show an empty editor for a frame on each of them.
   *
   * The Promise rejects with LockedError when the keyring is locked or this
   * device is not a recipient, and with UnavailableError when the file cannot
   * be read. The caller decides what to do about it; the editor shows the
   * placeholder, and asks for the passphrase for the first.
   *
   * @param {string} id @returns {string | Promise<string>}
   */
  function textOf(id) {
    const record = buffers.get(id);
    if (!record) return "";
    // Behind the PIN (§27): no reader gets the text, the editor shows its
    // pad first. The name, as for the other locked case: search reads it.
    if (isPinLocked(record)) {
      const err = new Error("locked with a PIN");
      err.name = "LockedError";
      return Promise.reject(err);
    }
    materialize(id);
    if (typeof record.content !== "string") {
      return bodyOf(id).then(({ content, enc }) =>
        enc ? decodeText(id, content, enc) : content
      );
    }
    if (!record.enc) return record.content;
    const cached = plain.get(id);
    if (cached !== undefined) return cached;
    return decodeText(id, record.content, record.enc);
  }

  /**
   * The text of a buffer, but only if it is in memory right now. Never starts
   * a file read or a decode: the note list calls this for every row on every
   * redraw to draw a preview (ui/sidebar.js), and textOf() there would read
   * every file and ask for the passphrase of every locked note.
   *
   * Undefined for a locked encrypted note and for a file body this window has
   * not read. For an encrypted note the only source is the plaintext map, so
   * a lock takes the text away here too, and the record's ciphertext can
   * never come back as "text".
   *
   * @param {string} id @returns {string | undefined}
   */
  function loadedText(id) {
    const record = buffers.get(id);
    if (!record) return undefined;
    // A note behind the PIN shows no text in a preview (§27).
    if (isPinLocked(record)) return undefined;
    materialize(id);
    if (record.enc) return plain.get(id);
    return typeof record.content === "string" ? record.content : undefined;
  }

  /**
   * Bounded opening slice (at most 2,300 chars, matching `preview.js`
   * `HEAD_MAX + PREVIEW_MAX`) of a buffer's in-memory text. Reads directly
   * from `liveDocs` in O(log N) when an unmaterialized `Text` rope is live so
   * phone row previews never flatten multi-megabyte documents on keystrokes.
   * @param {string} id @returns {string | undefined}
   */
  function loadedPreviewHead(id) {
    const record = buffers.get(id);
    if (!record || isPinLocked(record)) return undefined;
    const live = liveDocs.get(id);
    if (live) {
      if (record.enc && !plain.has(id)) return undefined;
      return live.sliceString(0, 2300);
    }
    if (record.enc) {
      const p = plain.get(id);
      return p === undefined ? undefined : p.slice(0, 2300);
    }
    return typeof record.content === "string" ? record.content.slice(0, 2300) : undefined;
  }

  /**
   * @param {string} id @param {string} content @param {import("../storage/idb.js").EncMeta} enc
   * @returns {Promise<string>}
   */
  function decodeText(id, content, enc) {
    return codec.decode(content, enc, keyring).then((text) => {
      // Not if the user locked while this decode ran: lockAll() already
      // cleared the map, and caching now would put plaintext back into it.
      // And only for the body the record holds: a Recent file read keeps
      // nothing in memory, its plaintext least of all (§23).
      if (keyring.isUnlocked && buffers.get(id)?.content === content) plain.set(id, text);
      return text;
    });
  }

  /**
   * Decode ciphertext that is not (yet) a record: an old revision the history
   * dialog fetched (architecture.md §13.6). It goes through this rather than
   * through codec.decode directly, so the keyring stays a dependency of the
   * store and not of a UI module.
   * @param {string} content @param {import("../storage/idb.js").EncMeta} enc
   * @returns {Promise<string>}
   */
  function decodeContent(content, enc) {
    return codec.decode(content, enc, keyring);
  }

  /**
   * Record a document edit from the editor (`Text` rope) or a programmatic
   * caller (`string`). `Text` ropes stay unmaterialized in `liveDocs` until
   * `persistNow` or a reader calls `materialize(id)`, and emit `"buffer-edit"`
   * instead of `"change"` so the sidebar patches only the edited row.
   * @param {string} id
   * @param {string | import("@codemirror/state").Text} content
   */
  function updateContent(id, content) {
    const record = buffers.get(id);
    if (!record) return;
    // No working copy: a file body this window has not read. The editor only
    // ever edits a state built from a read, so this cannot happen; it guards
    // the next line from turning an unknown body into an edit.
    if (typeof record.content !== "string" && !liveDocs.has(id) && !record.enc) return;

    const isRope =
      typeof content === "object" && content !== null && typeof content.iterLines === "function";

    if (record.enc) {
      if (isRope) {
        // No plaintext in memory means the doc is locked, and the state on
        // screen is the read-only placeholder. Nothing arriving from there is
        // this document's text, so it must never become its content.
        if (!plain.has(id)) return;
        const prevDoc = liveDocs.get(id);
        if (prevDoc === content) return;
        if (!prevDoc) {
          const cur = plain.get(id) ?? "";
          if (content.length === cur.length && content.length <= 4096 && content.toString() === cur) {
            return;
          }
        }
        liveDocs.set(id, content);
        record.firstLine = firstLineTitleFromDoc(content);
      } else {
        // Programmatic `updateContent(id, string)` callers may write to an
        // unlocked background tab whose preview was not pre-warmed on desktop (C3).
        if (!keyring.isUnlocked || isPinLocked(record)) return;
        materialize(id);
        if (plain.get(id) === content) return;
        plain.set(id, content);
        record.firstLine = firstLineTitle(content);
      }
    } else if (isRope) {
      const prevDoc = liveDocs.get(id);
      if (prevDoc === content) return;
      if (!prevDoc) {
        const cur = record.content ?? "";
        if (content.length === cur.length && content.length <= 4096 && content.toString() === cur) {
          return;
        }
      }
      liveDocs.set(id, content);
      if (record.sync) {
        record.firstLine = firstLineTitleFromDoc(content);
      }
      if (!record.title && (record.kind !== "file" || record.file?.spaceManaged)) {
        liveFirstLines.set(record, firstLineTitleFromDoc(content));
      }
    } else {
      materialize(id);
      // A replace (silent reload from disk) echoes straight back here through
      // the editor's update listener if unannotated. Without this guard that
      // echo would start a persist and push a revision nobody typed.
      if (record.content === content) return;
      record.content = content;
      if (record.sync) record.firstLine = firstLineTitle(content);
    }
    record.updatedAt = Date.now();
    if (id === activeId) emit("save", { status: "…" });
    emit("buffer-edit", { id });
    persistSoon(id);
  }

  /**
   * Record the buffer's language mode (architecture.md §9). The only writer of
   * `lang` and `langSource`.
   *
   * `langSource` is the whole conflict rule: a hand-picked syntax outranks
   * every later automatic guess, and nothing else needs to remember that. The
   * editor asks nothing before it sniffs; it just reports what it saw here.
   *
   * @param {string} id
   * @param {string} lang Language id from editor/lang.js.
   * @param {'auto' | 'user'} source Who decided.
   */
  async function setLang(id, lang, source) {
    const record = buffers.get(id);
    if (!record || !isLang(lang)) return;
    if (source === "auto" && record.langSource === "user") return;
    if (record.lang === lang && record.langSource === source) return;
    record.lang = lang;
    record.langSource = source;
    // Only a hand-picked syntax travels: an "auto" guess is re-derived from the
    // text on every device anyway, and pushing it would make every paste a
    // revision.
    if (source === "user") markDirty(record);
    await persist({ ...record });
    emit("lang", { id, lang });
  }

  /**
   * Switch a spellcheck language of one note on or off. The only writer of
   * `spellOff` besides a pull (applyMeta). Like a hand-picked syntax, the
   * choice travels with the note.
   *
   * No "change" event, as in setLang: the sync client reads "change" as an
   * edit of the text. The push goes with the next edit or the next poll.
   *
   * @param {string} id
   * @param {readonly string[]} spellOff The languages that are off, sorted.
   */
  async function setSpellOff(id, spellOff) {
    const record = buffers.get(id);
    if (!record) return;
    if ((record.spellOff ?? []).join() === spellOff.join()) return;
    record.spellOff = [...spellOff];
    markDirty(record);
    await persist({ ...record });
    emit("spell", { id });
  }

  /**
   * Set or clear the user label of a buffer (architecture.md §7, §9). An empty
   * name clears it, which puts a scratch buffer back on its first line.
   *
   * updatedAt deliberately stays where it is: a label writes no text, and
   * updatedAt orders Recent by the last edit.
   *
   * @param {string} id @param {string} title @returns {Promise<boolean>}
   */
  async function setTitle(id, title) {
    const record = buffers.get(id);
    if (!record) return false;
    const next = title.trim();
    if ((record.title || "") === next) return false;
    if (next) record.title = next;
    else delete record.title;
    // The title is plaintext metadata on the wire (architecture.md §5), so a
    // rename is a push of its own; nothing else would ever carry it.
    markDirty(record);
    if (needsSpaceFolderCreation(record) && !isEmpty(record)) {
      await writeStage(id);
    } else {
      await persist({ ...record });
    }
    emit("change");
    return true;
  }

  /**
   * Where this buffer's file sits, for a hover. The native backend knows the
   * absolute path; the browser API only ever told the page the folder-relative
   * one (architecture.md §17).
   * @param {BufferRecord | undefined} record @returns {string}
   */
  function diskPath(record) {
    if (!record || !record.file) return "";
    return fullPath(record) || record.file.path || record.file.name;
  }

  /**
   * The absolute path of this buffer's file, or "" when the device does not
   * know it. Only the desktop shell knows: a browser file handle never tells
   * the page where its file is (architecture.md §17). "Copy full path" and
   * the window title ask this, and show nothing for "".
   * @param {BufferRecord | undefined} record @returns {string}
   */
  function fullPath(record) {
    const handle = handleFor(record);
    return isNativeHandle(handle) ? handle.fullPath : "";
  }

  /**
   * Show this buffer's file in the file manager of the system ("Open
   * location"). Desktop shell only, and only a shell new enough to have the
   * command (capabilities.js canReveal). Rejects when the file is gone.
   * @param {BufferRecord | undefined} record @returns {Promise<boolean>}
   */
  async function revealFile(record) {
    const handle = handleFor(record);
    if (!isNativeHandle(handle)) return false;
    await reveal(handle);
    return true;
  }

  /**
   * Can this buffer's file be renamed where it sits? FileSystemFileHandle.move
   * is Chromium only. Nothing else can rename a picked file, so the UI asks
   * here before it offers a rename that could not work.
   * @param {BufferRecord} record
   */
  function canRenameFile(record) {
    const handle = handleFor(record);
    return Boolean(handle && typeof handle.move === "function");
  }

  /**
   * Rename the file on disk, then follow it in the record. Rejects from
   * handle.move() reach the caller: a taken name is worth reporting, and this
   * only ever runs from a click.
   * @param {string} id @param {string} name @returns {Promise<boolean>}
   */
  async function renameFile(id, name) {
    const record = buffers.get(id);
    const handle = handleFor(record);
    if (!record || !record.file || !handle || !canRenameFile(record)) return false;
    let next = name.trim();
    if (!next) return false;
    // move() with a separator in the name would move the file to another
    // directory. A rename box must never do that.
    if (/[\\/]/.test(next)) return false;
    // Disk encryption form follows the `.age` suffix (`wantsEncryptedDisk`);
    // toggling encryption belongs to Encrypt / Decrypt, never a bare rename.
    if (record.enc && !/\.age$/i.test(next)) {
      next = /\.[a-z0-9]+$/i.test(next) ? next + ".age" : next + ".md.age";
    } else if (!record.enc && /\.age$/i.test(next)) {
      return false;
    }
    if (next === record.file.name) return false;
    if (!(await ensurePermission(handle, "readwrite"))) return false;

    const wasEncryptedDisk = wantsEncryptedDisk(record);
    const willBeEncryptedDisk = /\.age$/i.test(next);
    const spaceDir =
      record.file.spaceManaged && record.files?.length && wasEncryptedDisk !== willBeEncryptedDisk
        ? await spaceDirHandle(spaceOf(record))
        : null;
    if (spaceDir && record.files?.length) {
      await sealSpaceAttachmentsToIdb(spaceDir, stemOfSpaceFile(record.file.name), record.files, {
        encrypted: wasEncryptedDisk,
        onServer: Boolean(record.sync && record.sync.rev > 0),
      }).catch(() => {});
    }
    await moveFile(record, handle, next);
    if (spaceDir && record.files?.length && wasEncryptedDisk !== wantsEncryptedDisk(record)) {
      await syncSpaceAttachmentsDir(spaceDir, stemOfSpaceFile(record.file.name), record.files, {
        encrypted: wantsEncryptedDisk(record),
      }).catch((err) => console.log("[vrtti] rename: converting space attachments failed:", id, err));
    }
    if (record.file) delete record.file.needsFirstLineRename;
    line1Exited.delete(id);
    await persist({ ...record });
    // A new extension is a new language. "auto", so a syntax the user picked
    // by hand survives the rename.
    await setLang(id, detectFromName(next), "auto");
    emit("change");
    return true;
  }

  /**
   * Rename the file on disk and follow it in the record and the handle store.
   * The record is not persisted here: the callers change more than the name
   * in one go and write it once. Rejects from handle.move() reach the caller.
   * @param {BufferRecord} record @param {any} handle @param {string} next
   */
  async function moveFile(record, handle, next) {
    if (!record.file) return;
    const previous = record.file.name;
    await handle.move(next);
    record.file.name = next;
    if (record.file.spaceManaged && record.sync?.space) {
      const oldStem = stemOfSpaceFile(previous);
      const newStem = stemOfSpaceFile(next);
      if (oldStem && newStem && oldStem !== newStem) {
        const dir = await spaceDirHandle(spaceOf(record));
        if (dir) {
          await renameDirectory(dir, oldStem, newStem).catch((err) =>
            console.log("[vrtti] paired attachment folder rename failed:", oldStem, "->", newStem, err)
          );
        }
      }
    }
    // path is display only, and its last segment is the file name.
    if (record.file.path) {
      record.file.path = record.file.path.slice(0, -previous.length) + next;
    }
    // The handle record carries the name for the stores that never load a
    // buffer; keep it in step, and keep addedAt as it was. The live handle
    // goes back with it, not the stored copy: a native handle carries its own
    // path and move() just changed it, so the copy in IndexedDB is one rename
    // behind. An FSA handle follows its file by itself and does not care.
    const stored = await getHandle(record.file.handleId);
    if (stored) {
      await putHandle({ ...stored, handle, name: next });
      post("file-handle", { kind: "put", id: record.file.handleId });
    }
  }

  /** @param {{local?: boolean}} [opts] */
  async function create({ local = false } = {}) {
    const record = newBufferRecord();
    // Inside a Space Window, new notes go to that window's space (overriding
    // the device's New notes setting, §28). Elsewhere, follow New notes.
    // `local` forces a device-only note (#new-local-buffer) without changing
    // the setting.
    // rev 0 means "never pushed", and dirty gets it into the first push, which
    // attaches it with baseRev null (architecture.md §13.6). Encrypted from
    // the start, also while empty (§27). No space, or a device with a
    // passphrase still locked: a local note, which the user can sync later.
    const wsSpace = workspaces.current().space;
    const space = local
      ? null
      : wsSpace && spaces.modeOf(wsSpace) !== undefined
        ? keyring.isUnlocked
          ? wsSpace
          : null
        : syncDefault() && keyring.isUnlocked
          ? spaces.defaultSpace()
          : null;
    if (space) {
      await initNewSpaceRecord(record, space).catch((err) => {
        console.log("[vrtti] new note stays local:", err);
      });
    }
    buffers.set(record.id, record);
    await persist(record);
    await workspaces.addTab(record.id);
    activate(record.id);
    emit("change");
    return record;
  }

  // ---- Encryption (architecture.md §5, §13.4) ------------------------------

  /**
   * Forget every decoded text. Runs when the keyring locks, and it is the
   * whole of "locking": the records keep their ciphertext, so nothing is lost
   * and nothing else has to change.
   */
  function lockAll() {
    plain.clear();
    for (const [id] of [...liveDocs]) {
      if (buffers.get(id)?.enc) liveDocs.delete(id);
    }
    const ids = [...buffers.values()].filter((b) => b.enc).map((b) => b.id);
    // The editor drops the cached states of these docs, which drops their undo
    // history too. Accepted and necessary: an undo buffer is plaintext.
    emit("lock", { ids });
  }

  // The store follows the keyring rather than the other way round: crypto.lock
  // is a keyring command and knows nothing about documents.
  let keyringUnlocked = keyring.isUnlocked;
  keyring.addEventListener("change", () => {
    if (keyringUnlocked === keyring.isUnlocked) {
      // Not a lock or an unlock: the keys or the recovery list changed.
      if (keyring.isUnlocked) void reencryptStale();
      return;
    }
    keyringUnlocked = keyring.isUnlocked;
    if (keyringUnlocked) {
      emit("unlock");
      // A change that arrived while locked could not re-wrap, unseal, or apply
      // pending plain-file pulls; do so now and trigger a sync round so held
      // dirty plain-file pushes go out right away.
      void unsealPending()
        .then(reencryptStale)
        .then(() => spaces.syncNow?.());
    } else lockAll();
  });

  // ---- Previews of encrypted notes (architecture.md §9, Phone mode) --------

  /**
   * The ciphertext of each note whose decode failed (a courier document, a
   * note this device is no recipient of), by id. Without it every "change",
   * so every keystroke, would try the same failed decode again. A new body
   * gets a new try.
   * @type {Map<string, string>}
   */
  const undecodable = new Map();
  /** @type {Set<string>} */
  const warmQueue = new Set();
  let warming = false;

  /**
   * Decode only the requested encrypted row ids into `plain` in the background
   * so visible rows of the phone note list show a 2-line preview without
   * decoding every encrypted note in the vault on desktop or off-screen (C3).
   * Plaintext stays in memory only, and `lockAll()` clears it as before.
   * @param {Iterable<string>} ids
   */
  async function warmPreviewsFor(ids) {
    for (const id of ids) warmQueue.add(id);
    if (warming || warmQueue.size === 0 || !keyring.isUnlocked) return;
    warming = true;
    /** @type {string[]} */
    const decodedIds = [];
    try {
      while (warmQueue.size > 0 && keyring.isUnlocked) {
        const next = warmQueue.values().next();
        if (next.done) break;
        const id = next.value;
        warmQueue.delete(id);
        const record = buffers.get(id);
        if (!record || !record.enc || typeof record.content !== "string" || isPinLocked(record)) {
          continue;
        }
        if (plain.has(id) || undecodable.get(id) === record.content) continue;
        const content = record.content;
        try {
          await decodeText(id, content, record.enc);
          undecodable.delete(id);
          if (plain.has(id)) decodedIds.push(id);
        } catch {
          undecodable.set(id, content);
        }
      }
    } finally {
      warming = false;
      if (!keyring.isUnlocked) warmQueue.clear();
      if (decodedIds.length > 0) emit("previews", { ids: decodedIds });
    }
  }

  /**
   * Is this document encrypted for an older recipient set than it should be?
   * A "space" note follows the log position (§27): a lower `spaceSeq` than
   * this device applied means the members changed since. A higher one means
   * this device is behind, and it leaves the note alone, or it would add
   * back a device that was removed. Any other preset counts recipients, as
   * before: fewer means a recovery key arrived since.
   * @param {BufferRecord} record @param {string} content Its encoded body.
   */
  function needsMoreRecipients(record, content) {
    if (!record.enc || !keyring.isSetUp || !age.isArmored(content)) return false;
    if (keyring.needsRekey(record.id)) return true;
    if (record.enc.preset === "space") {
      const space = record.sync?.space;
      if (!space || !spaces.recipients(space).length) return false;
      return needsReencrypt(wireSpaceSeq(record), spaces.logSeq(space));
    }
    return age.countRecipients(content) < keyring.recipientsFor(record.enc.preset).length;
  }

  /**
   * Every encrypted note and synced note, by id: what a change of the
   * passphrase switch encrypts again for the new keys (architecture.md §27,
   * keyring.rekeyIds), and what still exists of that list later. Plain synced
   * files are included because their server revisions are encrypted on the wire.
   * @returns {Set<string>}
   */
  function encryptedIds() {
    const ids = new Set();
    for (const record of buffers.values()) {
      if (isDocument(record) && (record.enc || (record.sync && !record.sync.tombstone))) {
        ids.add(record.id);
      }
    }
    return ids;
  }

  /**
   * Re-wrap every readable encrypted document (and mark stale plain synced
   * files for wire re-encryption) for the keyring as it is now (architecture.md
   * §20). Each window processes its own open tabs; only the sync leader
   * processes closed notes.
   */
  async function reencryptStale() {
    if (!keyring.isUnlocked) return;
    const mine = new Set(workspaces.current().tabs);
    const open = workspaces.openSet();
    const leader = isSyncLeader();
    let changed = false;
    // Notes of keyring.rekeyIds that need the old keys no more.
    /** @type {string[]} */
    const rekeyed = [];
    for (const record of [...buffers.values()]) {
      const id = record.id;
      const rekey = keyring.needsRekey(id);
      const plainSynced = isPlainSyncedFile(record);
      // A note in the trash is encrypted again only after a switch change:
      // after that, nothing else opens it. Never re-encrypt a pending tombstone.
      if (
        !isDocument(record) ||
        (!record.enc && !plainSynced) ||
        record.sync?.tombstone ||
        (record.trashedAt && !rekey)
      ) {
        continue;
      }
      // Each window mutates its own open tabs; only the sync leader handles
      // closed notes so two windows never race on disk or IndexedDB.
      if (open.has(id) ? !mine.has(id) : !leader) continue;
      if (saveTimers.has(id)) continue;
      if (plainSynced) {
        const space = record.sync?.space;
        if (!space || !spaces.recipients(space).length) continue;
        if (!needsReencrypt(wireSpaceSeq(record), spaces.logSeq(space))) {
          if (rekey) rekeyed.push(id);
          continue;
        }
        // Plain synced files stay readable UTF-8 on disk; pushPayload() encrypts
        // them on the fly for the current members. Wait for afterPush() before
        // calling keyring.rekeyDone() so old keys stay available if a 409 arrives.
        if (!record.sync.dirty) {
          record.sync.rewrap = true;
          record.sync.dirty = true;
          await persist({ ...record });
          changed = true;
        }
        continue;
      }
      // The body, not record.content: a Recent file-backed doc has none in
      // memory (§23), and its file is exactly what a re-wrap rewrites.
      let read;
      try {
        read = await bodyOf(id);
      } catch (err) {
        if (!(err instanceof UnavailableError)) throw err;
        if (!readFailed.has(id)) {
          readFailed.add(id);
          console.log("[vrtti] re-encrypt skipped, file not readable:", id, err.reason);
        }
        continue;
      }
      readFailed.delete(id);
      if (!needsMoreRecipients(record, read.content)) {
        if (rekey && age.isArmored(read.content)) rekeyed.push(id);
        continue;
      }
      let text;
      try {
        // No save is pending (tested above), so a cached plaintext is the
        // text of exactly this body.
        text = plain.get(id) ?? (await codec.decode(read.content, record.enc, keyring));
      } catch {
        // Not for this device, old keys included (a courier note): the old
        // keys do not help here, so they need not wait for it.
        if (rekey && keyring.isUnlocked) rekeyed.push(id);
        continue;
      }
      // The keyring may have locked while the decode ran (lockAll cleared
      // the map): stop, and the next unlock runs this again.
      if (!keyring.isUnlocked) return;
      let content;
      try {
        content = await encodeFor(record, text);
      } catch {
        // The space's members are not known here yet: the next log pull
        // runs this again.
        continue;
      }
      if (record.file) {
        // The re-wrap rewrites what it just read (§23): a stamp that moved
        // since is an edit this device never saw, and this round leaves the
        // file to it. The next keyring change or unlock tries again.
        const handle = handleFor(record);
        const stat = handle ? await lastModified(handle).catch(() => undefined) : undefined;
        if (stat === undefined || (read.mtime !== undefined && stat !== read.mtime)) continue;
        record.content = content;
        // A `.age` file on disk is wrapped the same way (§19).
        await writeFileNow(record);
      } else {
        record.content = content;
      }
      // A re-encryption is a change every member makes on its own, so a 409
      // on its push forks nothing (rewrap, see applyRemote). Text the user
      // typed and has not pushed yet keeps the push a real one.
      if (record.sync) {
        if (!record.sync.dirty) record.sync.rewrap = true;
        record.sync.dirty = true;
      }
      await persist({ ...record });
      // A Recent record keeps no body in memory (§23), unless the write
      // failed and the text is held as `unwritten`.
      if (!isMyTab(id)) dropBody(record);
      changed = true;
      if (rekey) rekeyed.push(id);
      console.log("[vrtti] re-encrypted for the current members:", id);
    }
    if (changed) emit("change");
    await keyring.rekeyDone(rekeyed, encryptedIds());
  }

  /**
   * Can this file change between plaintext and `.age` on disk? Both
   * directions rename the file (architecture.md §19), so a handle that cannot
   * move gets neither; the row menu says so instead of offering half of it.
   * @param {BufferRecord} record
   */
  function canEncryptFile(record) {
    return record.kind !== "file" || canRenameFile(record);
  }

  /**
   * The name a file takes when its content turns into age ciphertext, and
   * the name it takes back (architecture.md §19). `.age` is appended, never
   * substituted: `notes.md.age` still says what is inside, and lang.js strips
   * the envelope when it looks for the language.
   * @param {string} name
   */
  function encryptedName(name) {
    return name + ".age";
  }

  /** @param {string} name */
  function decryptedName(name) {
    const plain = name.replace(/\.age$/i, "");
    // A file called just ".age" keeps its name: an empty one is no name.
    return plain || name;
  }

  /**
   * Turn a plaintext doc into an encrypted one.
   *
   * A file-backed doc changes on disk too: the file is renamed to `.age`
   * first and the ciphertext written second, so the disk never holds age
   * bytes under a plain name (readFileForRecord would take them for text).
   * A failed write renames back, best effort, and the error reaches the
   * caller with the record untouched (architecture.md §19).
   *
   * @param {string} id @param {'this-device'} [preset]  Synced notes are
   *   encrypted by attachSync, never through here.
   * @returns {Promise<BufferRecord | null>}
   */
  async function encrypt(id, preset = "this-device") {
    const record = buffers.get(id);
    if (!record || record.enc) return null;
    // The command asks for setup and unlock before it gets here; a throw is
    // for a caller that skipped that, and must not be swallowed.
    if (!keyring.isUnlocked) throw new Error("encrypt: the keyring is locked");
    if (!canEncryptFile(record)) throw new Error("encrypt: this file cannot be renamed");

    const effectivePreset = record.sync ? "space" : preset;
    // The body, not record.content: a doc in Recent holds none (§23).
    const read = await bodyOf(id);
    const text = read.content;
    // encodeFor reads the record's enc: it works on a copy, so a failure
    // leaves the record untouched.
    const probe = { ...record, enc: codec.newEncMeta(effectivePreset) };
    const content = await encodeFor(probe, text);

    const handle = handleFor(record);
    const spaceDir =
      record.file?.spaceManaged && record.files?.length ? await spaceDirHandle(spaceOf(record)) : null;
    if (record.file && handle) {
      // The record already holds the latest text (updateContent), so a
      // pending debounce has nothing to add and would only race the writes.
      dropTimers(id);
      await refuseIfChanged(record, handle, read, "encrypt");
      if (!(await ensurePermission(handle, "readwrite"))) {
        throw new Error("encrypt: permission not granted");
      }
      const previous = record.file.name;
      // Seal plain `<stem>/` attachments back into IndexedDB before converting
      // `<stem>/` to encrypted blobs, because uploaded files were dropped from IDB.
      if (spaceDir && record.files?.length) {
        await sealSpaceAttachmentsToIdb(spaceDir, stemOfSpaceFile(previous), record.files, {
          encrypted: wantsEncryptedDisk(record),
          onServer: Boolean(record.sync && record.sync.rev > 0),
        });
      }
      const targetName = /\.age$/i.test(previous) ? previous : encryptedName(previous);
      if (targetName !== previous) await moveFile(record, handle, targetName);
      try {
        await writeFile(handle, content);
      } catch (err) {
        if (targetName !== previous) await moveFile(record, handle, previous).catch(() => {});
        // Whatever the file is called now, the record says the same.
        await persist({ ...record });
        throw err;
      }
      record.file.mtime = await lastModified(handle);
    }

    plain.set(id, text);
    record.enc = probe.enc;
    record.firstLine = probe.firstLine;
    // Immediately, not through persistSoon: the plaintext must not sit in
    // IndexedDB for another 300 ms once the user asked for this.
    record.content = content;
    if (spaceDir && record.file?.spaceManaged && record.files?.length) {
      await syncSpaceAttachmentsDir(spaceDir, stemOfSpaceFile(record.file.name), record.files, {
        encrypted: wantsEncryptedDisk(record),
      }).catch((err) => console.log("[vrtti] encrypt: converting space attachments failed:", id, err));
    }
    if (record.sync) {
      if (record.file) {
        // Synced disk file: the server already stores only age ciphertext, so
        // toggling local disk encryption does NOT purge server history or push.
        delete record.sync.spaceSeq;
        const cfg = storageOf(spaceOf(record));
        if (record.file.spaceManaged) {
          if (cfg.mode === "folder-enc") delete record.spaceOverride;
          else record.spaceOverride = { ...record.spaceOverride, form: "enc" };
        } else {
          record.spaceOverride = { place: "custom-file", form: "enc" };
        }
      } else {
        // Legacy plain in-app note: purge older plaintext revisions on server.
        record.sync.purge = true;
        record.sync.dirty = true;
      }
    }
    await persist({ ...record });
    // A doc encrypted from its Recent row keeps no body in memory (§23).
    if (!isMyTab(id)) dropBody(record);
    emit("change");
    return record;
  }

  /**
   * The pre-write check of encrypt and decrypt (§19, §23): they rewrite the
   * file from the text they hold, so a file that changed under them wins, as
   * for a keystroke. A loaded tab forks its text and takes the file; either
   * way the command stops with a refusal, and nothing was written.
   * @param {BufferRecord} record @param {any} handle
   * @param {{content: string, mtime?: number}} read The body the command holds.
   * @param {string} label
   */
  async function refuseIfChanged(record, handle, read, label) {
    const disk = await movedOnDisk(record, handle, read.mtime);
    if (!disk || disk.content === read.content) return;
    console.log("[vrtti] " + label + ": changed on disk", record.file?.name);
    if (isMyTab(record.id) && typeof record.content === "string") {
      await forkConflict(record);
      await replaceFromDisk(record.id, disk);
    }
    throw new Error(label + ": the file changed on disk");
  }

  /**
   * The way back. On disk the order is the mirror of encrypt(): the plaintext
   * is written first and the `.age` suffix dropped second, so a failed rename
   * leaves a plain file under an `.age` name, which the reader takes for what
   * it is (architecture.md §19).
   * @param {string} id @returns {Promise<BufferRecord | null>}
   */
  async function decrypt(id) {
    const record = buffers.get(id);
    if (!record || !record.enc) return null;
    // Notes stored in the app always remain encrypted at rest in IndexedDB.
    if (record.sync && !record.file) return null;
    if (!keyring.isUnlocked) throw new Error("decrypt: the keyring is locked");
    if (!canEncryptFile(record)) throw new Error("decrypt: this file cannot be renamed");
    const read = await bodyOf(id);
    const text = await plainOf(record, read.content);
    if (text === undefined) throw new codec.LockedError("decrypt: cannot read note");
    const prevSpaceSeq = wireSpaceSeq(record);

    const handle = handleFor(record);
    const spaceDir =
      record.file?.spaceManaged && record.files?.length ? await spaceDirHandle(spaceOf(record)) : null;
    if (record.file && handle) {
      dropTimers(id);
      await refuseIfChanged(record, handle, read, "decrypt");
      if (!(await ensurePermission(handle, "readwrite"))) {
        throw new Error("decrypt: permission not granted");
      }
      // Seal encrypted `<stem>/` blobs back into IndexedDB before rewriting
      // `<stem>/` as plain files so uploaded blobs already dropped from IDB survive.
      if (spaceDir && record.files?.length) {
        await sealSpaceAttachmentsToIdb(spaceDir, stemOfSpaceFile(record.file.name), record.files, {
          encrypted: wantsEncryptedDisk(record),
          onServer: Boolean(record.sync && record.sync.rev > 0),
        });
      }
      await writeFile(handle, text);
      record.file.mtime = await lastModified(handle);
      // The rename is the lesser half: the file holds plaintext now whatever
      // it is called, and the record below must follow the file. A taken
      // name is logged, and the `.age` name stays until the user renames it.
      await moveFile(record, handle, decryptedName(record.file.name)).catch((err) => {
        console.log("[vrtti] decrypt: the file keeps its name", record.file?.name, err);
      });
    }

    delete record.enc;
    record.content = text;
    plain.delete(id);
    if (spaceDir && record.file?.spaceManaged && record.files?.length) {
      // Match `<stem>/` mode to the resulting filename so a failed rename off
      // `.age` stays aligned with getSpaceAttachmentHandle() and readPlainAttachmentBytes().
      await syncSpaceAttachmentsDir(spaceDir, stemOfSpaceFile(record.file.name), record.files, {
        encrypted: wantsEncryptedDisk(record),
      }).catch((err) => console.log("[vrtti] decrypt: converting space attachments failed:", id, err));
    }
    if (record.sync) {
      // Local disk-form change only: wire revisions stay encrypted on the
      // server, so do not mark dirty; keep `firstLine` and copy `spaceSeq`.
      record.sync.spaceSeq = prevSpaceSeq;
      record.firstLine = firstLineTitle(text);
      if (record.file) {
        const cfg = storageOf(spaceOf(record));
        if (record.file.spaceManaged) {
          if (cfg.mode === "folder-plain") delete record.spaceOverride;
          else record.spaceOverride = { ...record.spaceOverride, form: "plain" };
        } else {
          record.spaceOverride = { place: "custom-file", form: "plain" };
        }
      }
    } else {
      delete record.firstLine;
    }
    await persist({ ...record });
    if (!isMyTab(id)) dropBody(record);
    emit("change");
    return record;
  }

  // ---- Disk files (architecture.md §2) ------------------------------------

  /**
   * Read a disk file the way a record wants it (architecture.md §13.4).
   *
   * A `.age` file is standard age ciphertext in one of two encodings. Armored
   * text goes into the record as it is; a binary file is armored here, because
   * a record's content is a string all the way down (IndexedDB, sync, the
   * editor). Both encodings are age, and the age CLI reads either, so nothing
   * is lost by picking one. A `.age` file that is neither is just a file with
   * a confusing name, and stays plaintext.
   *
   * Every read of a file into a record goes through this, not readFile: the
   * one that forgets it would open a note full of base64.
   *
   * @param {any} handle @param {string} name
   * @returns {Promise<{content: string, lastModified: number, enc?: import("../storage/idb.js").EncMeta}>}
   */
  async function readFileForRecord(handle, name) {
    if (!/\.age$/i.test(name)) return readFile(handle);
    const { bytes, lastModified } = await readFileBytes(handle);
    // Lossy for binary input, and that is fine: it is only read to test for
    // the armor header, which is ASCII.
    const text = new TextDecoder().decode(bytes);
    // "this-device" until the record says more: a synced `.age` file keeps
    // the preset "space" of its record (takeDisk, §23).
    if (age.isArmored(text)) {
      return { content: text, lastModified, enc: { v: 1, preset: "this-device" } };
    }
    if (age.isAgeFile(bytes)) {
      return {
        content: age.armor.encode(bytes),
        lastModified,
        enc: { v: 1, preset: "this-device" },
      };
    }
    return { content: text, lastModified };
  }

  /** @param {any} handle @returns {Promise<BufferRecord | null>} */
  async function bufferForHandle(handle) {
    for (const record of buffers.values()) {
      const known = handleFor(record);
      // isSameEntry, never a name match: two folders can hold two different
      // files called notes.md.
      if (await sameEntry(known, handle)) return record;
    }
    return null;
  }

  /**
   * Point a record at a disk file: store the handle, convert the record.
   * @param {BufferRecord} record @param {any} handle
   */
  async function linkFile(record, handle) {
    // Re-targeting a file buffer (Save to disk on an already saved buffer):
    // nothing else owns the old handle, so it goes with the link.
    if (record.file) {
      const oldId = record.file.handleId;
      handles.delete(oldId);
      needsPermission.delete(oldId);
      await deleteHandle(oldId);
      post("file-handle", { kind: "delete", id: oldId });
    }
    const handleId = crypto.randomUUID();
    await putHandle({
      id: handleId,
      kind: "file",
      handle,
      name: handle.name,
      addedAt: Date.now(),
    });
    handles.set(handleId, handle);
    post("file-handle", { kind: "put", id: handleId });
    record.kind = "file";
    // No mtime here: it is the stamp of this device's last read or write of
    // the file (§23), and the caller's read or write that follows sets it.
    record.file = { handleId, name: handle.name };
  }

  /**
   * Open a disk file as a buffer. A file that is already open is activated
   * instead of opened twice.
   * @param {any} handle
   * @param {{path?: string}} [options] path is where the file sits inside the
   *   folder it was opened from ("sub/notes.md"). Display only, and absent for
   *   picker-opened files. It must never replace file.name: the name is what
   *   titles the buffer and what the save picker suggests.
   */
  async function createFromFile(handle, options = {}) {
    const existing = await bufferForHandle(handle);
    if (existing) {
      // The file never left the disk, so a trashed record for it is simply
      // the record again (architecture.md §22).
      if (existing.trashedAt) await restore(existing.id);
      if (options.pairedDir && !existing.files?.length) {
        await loadLocalArchiveAttachments(existing.id, options.pairedDir);
      }
      // reopen() knows the three cases: a tab here, a tab in another window,
      // or Recent.
      await reopen(existing.id);
      return existing;
    }
    // Stat before reading so large files open their tab immediately and stream
    // with a non-blocking progress bar instead of blocking createFromFile.
    let streamLarge = false;
    let initialMtime;
    let initialSize = 0;
    if (!/\.age$/i.test(handle.name) && largeHooks?.shouldStreamFile) {
      const file = await handle.getFile();
      if (largeHooks.shouldStreamFile(file.size)) {
        streamLarge = true;
        initialMtime = file.lastModified;
        initialSize = file.size;
      }
    }
    const record = newBufferRecord();
    if (streamLarge) {
      delete record.content;
    } else {
      const { content, enc, lastModified: mtime } = await readFileForRecord(handle, handle.name);
      // The working copy of the tab this opens; persist keeps it out of the row.
      record.content = content;
      if (enc) record.enc = enc;
      initialMtime = mtime;
    }
    await linkFile(record, handle);
    if (record.file && initialMtime !== undefined) record.file.mtime = initialMtime;
    // Set here rather than through setLang: the record is not in `buffers`
    // yet, and nothing is listening for it. The first putBuffer below carries
    // the language, so no extra write happens.
    record.lang = detectFromName(handle.name);
    record.langSource = "auto";
    // record.file exists here (linkFile just set it); the check is for ts-check.
    if (options.path && record.file) record.file.path = options.path;
    buffers.set(record.id, record);
    if (options.pairedDir) {
      await loadLocalArchiveAttachments(record.id, options.pairedDir);
    }
    await persist({ ...record });
    await workspaces.addTab(record.id);
    if (streamLarge) {
      // Start streaming synchronously before activate() so the progress bar
      // renders on the very first frame without an extra stat round trip.
      largeHooks?.startOpen?.({
        id: record.id,
        name: handle.name,
        handle,
        size: initialSize,
        mtime: initialMtime ?? 0,
      });
    }
    activate(record.id);
    emit("change");
    return record;
  }

  /**
   * Open a browser-dropped plain-text `File` without a FileSystemFileHandle
   * (for example in Firefox or Safari). Above the large-file threshold, streams
   * the `File` straight into the Web Worker instead of blocking on `file.text()`.
   * @param {File} file
   */
  async function createFromBlob(file) {
    if (largeHooks?.shouldStreamFile?.(file.size) && largeHooks?.startOpenBlob) {
      const record = newBufferRecord();
      record.title = file.name;
      record.lang = detectFromName(file.name);
      record.langSource = "auto";
      record.content = "";
      buffers.set(record.id, record);
      await persist({ ...record });
      await workspaces.addTab(record.id);
      largeHooks.startOpenBlob({ id: record.id, name: file.name, blob: file });
      activate(record.id);
      emit("change");
      return record;
    }
    const text = await file.text();
    return createFrom({
      content: text,
      title: file.name,
      lang: detectFromName(file.name),
      langSource: "auto",
    });
  }

  /** @param {BufferRecord} record @returns {string} */
  function suggestedName(record) {
    if (record.file && !record.file.spaceManaged) return record.file.name;
    // Characters no common file system accepts; the picker still lets the user
    // rename, this is only the proposal.
    const base = titleOf(record).replace(/[\\/:*?"<>|]+/g, "-").trim();
    const name = (base || "untitled") + ".md";
    if (record.sync) {
      // Suggest `.md` by default for In the app and plain-folder spaces;
      // suggest `.md.age` when the space stores encrypted files.
      const cfg = storageOf(spaceOf(record));
      const preferEnc = cfg.mode === "folder-enc" || Boolean(record.file?.spaceManaged && record.enc);
      return preferEnc ? encryptedName(name) : name;
    }
    // Local encrypted buffer suggests `.md.age`, plain local suggests `.md`.
    return record.enc ? encryptedName(name) : name;
  }

  /**
   * Write a buffer to a picked custom file, then keep it linked.
   * For space notes, suggests `.md` (or `.md.age` in encrypted-folder spaces),
   * encrypts or decrypts based on whether the chosen name ends in `.age`,
   * removes any old space-managed file, and sets `spaceOverride`.
   *
   * @param {string} id
   * @param {{
   *   authorizePlain?: () => Promise<boolean>,
   *   authorizeEnc?: () => Promise<boolean>,
   * }} [opts]
   */
  async function saveAs(id, { authorizePlain, authorizeEnc } = {}) {
    const record = buffers.get(id);
    if (!record) return null;
    const pending = saveTimers.has(id);
    dropTimers(id);
    if (pending) await persistNow(id);
    materialize(id);

    const allowAge = Boolean(keyring.isSetUp || record.sync);
    const handle = await saveFilePicker(suggestedName(record), { allowAge });
    const wantEnc = /\.age$/i.test(handle.name);

    if (!wantEnc && (record.enc || record.pin)) {
      if (authorizePlain && !(await authorizePlain())) return null;
    } else if (wantEnc && !record.enc) {
      if (authorizeEnc && !(await authorizeEnc())) return null;
    }

    const prevSpaceSeq = wireSpaceSeq(record);
    const raw = await body(id);
    /** @type {string} */
    let diskContent = raw;
    /** @type {string | undefined} */
    let plainText;
    /** @type {import("../storage/idb.js").EncMeta | undefined} */
    let nextEnc = record.enc;

    if (wantEnc) {
      if (record.enc && (!record.sync || record.enc.preset === "space") && age.isArmored(raw)) {
        diskContent = raw;
        plainText = plain.get(id);
      } else {
        plainText = record.enc ? await plainOf(record, raw) : raw;
        if (plainText === undefined) throw new Error("saveAs: cannot read note to encrypt");
        if (!keyring.isUnlocked) throw new Error("saveAs: the keyring is locked");
        const preset = record.sync ? "space" : "this-device";
        const probe = { ...record, enc: codec.newEncMeta(preset) };
        diskContent = await encodeFor(probe, plainText);
        nextEnc = probe.enc;
      }
    } else {
      if (record.enc) {
        plainText = await plainOf(record, raw);
        if (plainText === undefined) throw new Error("saveAs: cannot decrypt note");
        diskContent = plainText;
      } else {
        plainText = raw;
        diskContent = raw;
      }
      nextEnc = undefined;
    }

    const oldFile = record.file;
    const oldHandle = handleFor(record);
    const oldWasEnc = Boolean(record.enc);

    const written = await writeFile(handle, diskContent);
    const mtime = typeof written?.mtime === "number" ? written.mtime : await lastModified(handle);
    await linkFile(record, handle);
    if (record.file) record.file.mtime = mtime;

    if (wantEnc && nextEnc) {
      record.enc = nextEnc;
      if (plainText !== undefined) {
        record.firstLine = firstLineTitle(plainText);
        if (isMyTab(id)) plain.set(id, plainText);
      }
      if (record.sync) delete record.sync.spaceSeq;
    } else {
      delete record.enc;
      plain.delete(id);
      if (record.sync) {
        record.sync.spaceSeq = prevSpaceSeq;
        record.firstLine = firstLineTitle(diskContent);
      } else {
        delete record.firstLine;
      }
    }

    if (record.sync) {
      record.spaceOverride = { place: "custom-file", form: wantEnc ? "enc" : "plain" };
    }

    // Re-targeting an existing file-backed note is a move (out of a space
    // folder or to a new custom path): delete the old file once the new write
    // succeeds, unless the user picked the exact same file entry.
    let moved = false;
    if (oldFile && oldHandle && !(await sameEntry(oldHandle, handle))) {
      moved = true;
      // When moving a space-managed note out of its space folder, seal `<stem>/`
      // back into IndexedDB before deleting the old file and `<stem>/`.
      if (oldFile.spaceManaged && record.files?.length) {
        const oldDir = await spaceDirHandle(spaceOf(record));
        const oldStem = stemOfSpaceFile(oldFile.name);
        if (oldDir && oldStem) {
          await sealSpaceAttachmentsToIdb(oldDir, oldStem, record.files, {
            encrypted: oldWasEnc,
            onServer: Boolean(record.sync && record.sync.rev > 0),
          }).catch((err) => console.log("[vrtti] saveAs: sealing space attachments failed:", id, err));
          await removeEntry(oldDir, oldStem, { recursive: true, ignoreMissing: true }).catch(() => {});
        }
        for (const entry of record.files) delete entry.diskName;
      }
      if (canRemoveFile(oldHandle)) {
        await removeFile(oldHandle).catch((err) => {
          if (err?.name !== "NotFoundError") {
            console.log("[vrtti] saveAs: removing old file failed:", oldFile.name, err);
          }
        });
      }
    }

    record.content = diskContent;
    if (record.langSource !== "user") {
      record.lang = detectFromName(handle.name);
      record.langSource = "auto";
    }
    await persist({ ...record });
    if (!isMyTab(id)) dropBody(record);
    if (id === activeId) emit("save", { status: "saved" });
    emit("change");
    return { record, encrypted: wantEnc, moved };
  }

  /**
   * Disk wins. The record takes the file's text and the editor swaps it in as
   * one change, so undo history survives (architecture.md §2 replace path).
   * An external edit is an edit (§23): it is marked for the next push, so it
   * reaches the other devices.
   * @param {string} id
   * @param {{content: string, mtime: number, enc?: import("../storage/idb.js").EncMeta}} [disk]
   *   A read the caller already made, so the file is not read twice.
   * @param {{edit?: boolean}} [options] edit: false for a file this device's
   *   own sync leader just wrote from a pull, which is no news to the server.
   */
  async function replaceFromDisk(id, disk, { edit = true } = {}) {
    const record = buffers.get(id);
    if (!record || !record.file || !handleFor(record)) return;
    takeDisk(record, disk ?? (await readBody(record)));
    if (edit) {
      record.updatedAt = Date.now();
      markDirty(record);
    }
    // If an external tool wrote plain UTF-8 into a synced `.md.age` file,
    // re-encrypt it back to disk immediately while unlocked (never detaching).
    if (!record.enc && record.sync && wantsEncryptedDisk(record) && keyring.isUnlocked) {
      await sealForSpace(record, spaceOf(record)).catch((err) =>
        console.log("[vrtti] re-encrypting .age file after external edit deferred:", id, err)
      );
    }
    await persist({ ...record });
    await announceReplace(record);
    emit("change");
  }

  /**
   * Tell the editor that a record's text was replaced under it, by the disk
   * poll or by a pull. Shared by both, because the rule is the same and it is
   * easy to get wrong: "replace" carries EDITOR text, so new ciphertext has to
   * be decoded first, and a record this device cannot read has to become a
   * locked placeholder instead of an empty document.
   * @param {BufferRecord} record
   */
  async function announceReplace(record) {
    // A plain note behind the PIN too: "replace" would put its text on
    // screen. An encrypted one gets here through textOf's LockedError.
    if (isPinLocked(record)) {
      emit("lock", { ids: [record.id] });
      return;
    }
    if (!record.enc) {
      emit("replace", { id: record.id, content: record.content });
      return;
    }
    try {
      emit("replace", { id: record.id, content: await textOf(record.id) });
    } catch (err) {
      emit("lock", { ids: [record.id] });
    }
  }

  /**
   * The local text forks into a scratch buffer, the file buffer then takes the
   * disk version. Nothing is lost and nothing prompts.
   * @param {BufferRecord} record
   * @param {string} [text] The encoded text to fork, when it is not the one
   *   in memory: a pull forks the DISK text of a file that changed under it,
   *   and a Recent record holds no text in memory at all (§23).
   * @param {string} [plainText] The text itself, when the caller holds it:
   *   a note this device lost may be encrypted for members it is not one of
   *   any more, but its plaintext is still in memory (trashNote).
   */
  async function forkConflict(record, text = record.content ?? "", plainText) {
    const fork = newBufferRecord();
    if (record.pin) fork.pin = true;
    if (record.files?.length) fork.files = record.files.map(wireAttachmentMeta);
    // An externally overwritten `.age` file holds raw UTF-8 while `record.enc`
    // is still set until takeDisk runs; never copy non-armored text as `.enc`.
    const isCiphertext = Boolean(record.enc && age.isArmored(text));
    if (plainText === undefined && !isCiphertext) {
      plainText = text;
    }
    // A copy is a local note (§27): a note encrypted for its space forks as
    // plain text when this device can read it.
    if (plainText === undefined && isCiphertext && record.enc?.preset === "space") {
      plainText = await codec.decode(text, record.enc, keyring).catch(() => undefined);
    }
    if (plainText !== undefined) {
      const label =
        !record.enc && record.file && !record.file.spaceManaged ? record.file.name : titleOf(record);
      fork.content =
        "conflict copy of " + label + " (" + new Date().toISOString() + ")\n\n" + plainText;
    } else if (isCiphertext && record.enc) {
      // Ciphertext, copied byte for byte. The usual "conflict copy of …"
      // prefix would corrupt the age file and make the copy undecryptable, so
      // the note goes into the title, which is plaintext by design (§7).
      // Works without any key: a courier device forks conflicts too (§5).
      fork.content = text;
      fork.enc = record.enc.preset === "space" ? codec.newEncMeta("this-device") : { ...record.enc };
      fork.title = "conflict copy of " + titleOf(record);
    } else {
      fork.content =
        "conflict copy of " +
        (record.file && !record.file.spaceManaged ? record.file.name : titleOf(record)) +
        " (" +
        new Date().toISOString() +
        ")\n\n" +
        text;
    }
    buffers.set(fork.id, fork);
    await persist(fork);
    // Open next to the original, so the user sees the copy exists.
    await workspaces.addTab(fork.id);
    // Not activated on purpose: an edit made in another program must never
    // move the caret out of what the user is typing in.
    emit("change");
    return fork;
  }

  // ---- Sync (architecture.md §3, §13.6) ------------------------------------
  //
  // The store owns the whole conflict policy; the sync client only moves rows
  // over the wire and calls in here. That split is what makes the rules
  // testable without a server, and what keeps "when do we fork?" in one file.

  /**
   * One revision row as the server returns it (architecture.md §7, §13.5).
   * @typedef {Object} Change
   * @property {string} docId
   * @property {number} rev
   * @property {number} seq
   * @property {'text' | 'deleted' | 'detached'} kind
   * @property {string | null} [content]
   * @property {RecordMeta | null} [meta]
   * @property {string} deviceId
   * @property {number} clientTime
   * @property {number} serverTime
   * @property {string} [space]  Absent from a server older than spaces (§25),
   *   which every reader takes as DEFAULT_SPACE.
   */

  /**
   * The metadata that travels with a revision. The server stores it in the
   * clear and refuses any other key (architecture.md §27), so everything that
   * says something about the note goes into `sealed`.
   * @typedef {Object} RecordMeta
   * @property {import("../storage/idb.js").EncMeta} [enc]
   * @property {'scratch' | 'keyring' | 'shared-settings'} [kind]
   * @property {string} [sealed]  Armored age, for the same readers as the text: SealedMeta.
   * @property {string[]} [files]  Plain list of referenced blob ids (full + thumb) for server GC.
   */

  /**
   * What `meta.sealed` holds (architecture.md §27).
   * @typedef {Object} SealedMeta
   * @property {string} line  The first line of the text, the row's title.
   * @property {string} origin  The device id of the first revision.
   * @property {number} [createdAt]  Note creation timestamp (epoch ms) for space-folder naming.
   * @property {string} [title]  The user's title.
   * @property {string} [lang]
   * @property {'auto' | 'user'} [langSource]
   * @property {true} [pin]  Locked with a PIN.
   * @property {string[]} [spellOff]  The languages switched off for the note.
   * @property {import("../storage/idb.js").AttachmentMeta[]} [files]  Ordered note attachments.
   */

  /**
   * Attach a record to a server target (architecture.md §3 "What syncs").
   *
   * There is no detach for a note here any more: "Stop syncing" left the row
   * menu on 2026-11-27, because one click on one device turned the note into
   * separate local copies on every device. A note leaves its space through
   * the Trash (and "Restore as local"). The `detached` tombstone itself
   * stays: a synced file uses it (trashBuffer, sealSynced), and applyRemote
   * still obeys one from an older build.
   *
   * @param {string} id
   * @param {string} [space] Where a new sync goes; the device's default
   *   space when absent (§25). An existing sync keeps its space: a move is
   *   move(), never a second "Sync to".
   */
  async function attachSync(id, space) {
    const record = buffers.get(id);
    if (!record) return null;
    // An already attached record is left alone: overwriting its rev with 0
    // would make the next push claim a revision the server passed long ago.
    if (!record.sync && isSystemRecord(record)) {
      // The device directory is no note: it is plain JSON in its own space,
      // and the server lets it through as the one exception (§27). The
      // shared settings live in the same space, as an age file (§29).
      record.sync = { rev: 0, dirty: true, space: KEYRING_SPACE };
    } else if (!record.sync) {
      const target = space ?? spaces.defaultSpace();
      if (!target) throw new Error("sync: this device is in no space");
      if (record.file) {
        if (!record.enc) {
          // Existing plain local file: keep plain UTF-8 on disk and mark as a
          // custom-file override; pushPayload() encrypts on the fly on push.
          const text = await body(id);
          record.sync = { rev: 0, dirty: true, space: target };
          record.firstLine = firstLineTitle(text);
          record.spaceOverride = { place: "custom-file", form: "plain" };
        } else {
          // Existing encrypted local `.age` file: re-seal for the space and
          // mark as a custom-file override.
          await sealForSpace(record, target);
          record.spaceOverride = { place: "custom-file", form: "enc" };
        }
      } else {
        // Local in-app note: seal for space and move into the space folder if
        // the destination space uses one.
        await sealForSpace(record, target);
        if (storageOf(target).mode !== "app" && !isEmpty(record)) {
          await placeInSpace(record, {
            space: target,
            text: plain.get(id),
            persistRecord: false,
          }).catch((err) =>
            console.log("[vrtti] attachSync space-folder placement deferred:", id, err)
          );
        }
      }
    } else if (record.sync.tombstone) {
      // A detach still waits to be pushed (a build before 2026-11-27 had
      // "Stop syncing"). The last click wins, so the pending detach is
      // dropped instead of being sent and then undone by a second attach.
      delete record.sync.tombstone;
      record.sync.dirty = true;
    }
    await persist({ ...record });
    if (!isMyTab(id)) dropBody(record);
    emit("change");
    return record;
  }

  /** The tombstone push landed: this record is a local one again. @param {string} id */
  async function clearSync(id) {
    const record = buffers.get(id);
    if (!record || !record.sync) return;
    delete record.sync;
    // Reset closedAt when a closed synced note becomes local so its 30-day
    // Recent clock starts now rather than from when its tab closed months ago.
    if (!record.trashedAt && !workspaces.openSet().has(id)) {
      record.closedAt = Date.now();
    }
    await toLocal(record);
    await persist({ ...record });
    if (!isMyTab(id)) dropBody(record);
    emit("change");
  }

  /** The purge call landed; the old plaintext revisions are gone. @param {string} id */
  async function clearPurge(id) {
    const record = buffers.get(id);
    if (!record || !record.sync) return;
    delete record.sync.purge;
    await persist({ ...record });
  }

  /**
   * The body of one push (architecture.md §13.5), and the file stamp that
   * body matches. A file-backed body is read here (§23), so this rejects with
   * UnavailableError when the file cannot be read; the client skips the
   * record, which stays dirty.
   *
   * `sentMtime` exists because the leader reads files, not the owner's
   * memory: it can push a file that is one debounce behind the owner's
   * text, and afterPush keeps the record dirty when the stamp has moved
   * since, so the rest goes with the next round.
   * @param {BufferRecord} record
   * @param {{ includeFilesMeta?: boolean }} [opts]
   */
  async function pushPayload(record, { includeFilesMeta = true } = {}) {
    const tombstone = record.sync?.tombstone;
    /** @type {RecordMeta} */
    const meta = {};
    // A file-backed doc travels as a scratch doc, always: the disk link is per
    // device (architecture.md §3), and the other device has no such file. Do
    // not "fix" this by sending kind 'file'; it would arrive as a broken link.
    meta.kind = isSystemRecord(record) ? /** @type {"keyring" | "shared-settings"} */ (record.kind) : "scratch";
    if (record.enc !== undefined) meta.enc = record.enc;
    let sentMtime = record.file?.mtime;
    /** @type {number | undefined} */
    let sentSpaceSeq;
    /** @type {string | undefined} */
    let sentFirstLine;
    /** @type {string | null} */
    let content = null;
    /** @type {string | undefined} */
    let readers;
    if (!tombstone) {
      const read = await bodyOf(record.id);
      content = read.content;
      if (record.file) sentMtime = read.mtime;
      if (record.kind === "shared-settings") {
        // Plain JSON on this device, like every setting, and an age file on
        // the wire: the words come from the user's notes, and the server
        // reads no note text (§29). The readers are the known devices,
        // because the settings belong to no space.
        const recipients = [...spaces.knownRecipients()].sort();
        readers = recipients.join("\n");
        // The list of readers goes inside the encrypted text. An age file
        // hides who can open it, so without the list a device that pulls this
        // revision could not tell whether a device it knows was left out, and
        // each device would push the settings back once to be safe.
        const wire = JSON.stringify({ ...readSettings(read.content), readers: recipients });
        content = await codec.encode(wire, codec.newEncMeta("space"), keyring, recipients);
      } else if (record.kind !== "keyring") {
        // Wire encryption checks actual bytes read, not just `record.enc`:
        // plain synced `.md` files and externally plain-written `.md.age` files
        // both arrive here as UTF-8 and must be encrypted before upload.
        if (!age.isArmored(read.content)) {
          if (!keyring.isUnlocked) {
            throw new UnavailableError("locked", "keyring locked while encrypting " + record.id);
          }
          const space = spaceOf(record);
          const members = spaces.recipients(space);
          if (!members.length) {
            throw new UnavailableError("missing", "space members not known for " + space);
          }
          sentSpaceSeq = spaces.logSeq(space);
          /** @type {import("../storage/idb.js").EncMeta} */
          const wireEnc = { v: 1, preset: "space", spaceSeq: sentSpaceSeq };
          content = await codec.encode(read.content, wireEnc, keyring, members);
          meta.enc = wireEnc;
          sentFirstLine = firstLineTitle(read.content);
          // External plain-text write into a `.md.age` file: write the age
          // ciphertext back to disk and restore `record.enc` so disk stays
          // encrypted. Closed files (and this window's own tabs) write directly.
          if (wantsEncryptedDisk(record)) {
            const owner = workspaces.ownerOf(record.id);
            const handle = handleFor(record);
            if (handle && (!owner || owner === workspaces.id)) {
              const opts = read.mtime !== undefined ? { expectedMtime: read.mtime } : undefined;
              try {
                if (await ensurePermission(handle, "readwrite")) {
                  const written = await writeFile(handle, content, opts);
                  const newMtime =
                    typeof written?.mtime === "number" ? written.mtime : await lastModified(handle);
                  if (record.file) {
                    record.file.mtime = newMtime;
                    delete record.file.unwritten;
                  }
                  sentMtime = newMtime;
                  record.enc = wireEnc;
                  record.firstLine = sentFirstLine;
                  if (isMyTab(record.id)) {
                    record.content = content;
                    plain.set(record.id, read.content);
                  }
                  await persist({ ...record });
                  if (!isMyTab(record.id)) dropBody(record);
                }
              } catch (err) {
                // If the file moved or failed mid-write, still push the valid
                // ciphertext; the next focus/poll round will reconcile disk.
                console.log("[vrtti] re-encrypting .age file on push skipped:", record.id, err);
              }
            }
          }
        }
        // Everything else about a note travels sealed, for the same readers
        // as its text (§27): the server holds no readable title.
        record.origin ??= await deviceId();
        meta.sealed = await sealMeta(record, sentFirstLine);
        // Send plain blob id references when the server supports files (or the
        // note carries attachments) so removing the last attachment clears doc_files.
        if (includeFilesMeta || record.files?.length) {
          meta.files = attachmentIdsOf(record.files);
        }
      }
    }
    const payload = {
      // null is "attach without a claim". rev 0 is not a revision the server
      // ever had, so claiming it would 409 for ever on the very first push.
      baseRev: record.sync && record.sync.rev !== 0 ? record.sync.rev : null,
      kind: tombstone ?? "text",
      content,
      meta,
      clientTime: record.updatedAt,
      space: spaceOf(record),
    };
    return { payload, sentMtime, readers, sentSpaceSeq, sentFirstLine };
  }

  /**
   * The fields of a note that must stay secret, as one age blob for the
   * members of its space (architecture.md §27): the user's title, the first
   * line, creation time, the language, the PIN mark and the device that made the note.
   * @param {BufferRecord} record @param {string} [lineOverride] @returns {Promise<string>}
   */
  async function sealMeta(record, lineOverride) {
    /** @type {SealedMeta} */
    const fields = { line: lineOverride ?? record.firstLine ?? "", origin: record.origin ?? "" };
    if (typeof record.createdAt === "number" && Number.isFinite(record.createdAt) && record.createdAt > 0) {
      fields.createdAt = record.createdAt;
    }
    if (record.title) fields.title = record.title;
    if (record.lang) fields.lang = record.lang;
    if (record.langSource) fields.langSource = record.langSource;
    if (record.pin) fields.pin = true;
    // Always sent, an empty list when both languages are on: applyMeta reads
    // a missing list as "keep this device's own" (see there).
    fields.spellOff = record.spellOff ?? [];
    if (record.files?.length) {
      fields.files = record.files.map(wireAttachmentMeta);
    }
    const space = record.sync?.space ?? "";
    return codec.encode(JSON.stringify(fields), codec.newEncMeta("space"), keyring, spaces.recipients(space));
  }

  /**
   * Open `meta.sealed`; null when this device cannot (locked, or not a
   * reader), or when it is not a sealed object.
   * @param {unknown} text @returns {Promise<SealedMeta | null>}
   */
  async function unseal(text) {
    if (typeof text !== "string" || !keyring.isUnlocked) return null;
    try {
      const value = JSON.parse(await codec.decode(text, codec.newEncMeta("space"), keyring));
      return value && typeof value === "object" && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }

  /**
   * After an unlock: open sealed metadata and apply pulled revisions that
   * waited in IndexedDB while locked (plain synced files and folder-space
   * notes). Scoped to this window's open tabs plus closed notes in the leader.
   */
  async function unsealPending() {
    if (!keyring.isUnlocked) return;
    const mine = new Set(workspaces.current().tabs);
    const open = workspaces.openSet();
    const leader = isSyncLeader();
    let changed = false;
    /** @type {BufferRecord[]} */
    const unsealedWithFiles = [];
    for (const record of [...buffers.values()]) {
      if (!keyring.isUnlocked) break;
      const id = record.id;
      if (open.has(id) ? !mine.has(id) : !leader) continue;
      if (record.pendingPull) {
        const pending = record.pendingPull;
        if (record.sync && pending.rev <= record.sync.rev) {
          delete record.pendingPull;
          await persist({ ...record });
        } else {
          await applyRemote(pending, { local: true });
        }
        changed = true;
        continue;
      }
      if (!record.sealed) {
        if (
          !record.file &&
          record.trashedFile &&
          record.sync &&
          !isSystemRecord(record) &&
          !record.trashedAt &&
          !record.sync.tombstone
        ) {
          await restoreDiskPlacement(record, { space: spaceOf(record), persistRecord: true }).catch(
            (err) => console.log("[vrtti] materializing revived custom file on unlock failed:", id, err)
          );
          changed = true;
          continue;
        }
        // Materialize any folder-space note that arrived while locked (or while
        // the space folder was temporarily unmounted) and still lives in IDB.
        if (
          !record.file &&
          !record.spaceOverride?.place &&
          record.sync &&
          !isSystemRecord(record) &&
          !record.trashedAt &&
          !record.sync.tombstone &&
          !isEmpty(record) &&
          storageOf(spaceOf(record)).mode !== "app"
        ) {
          const overrideForm = record.spaceOverride?.form;
          await placeInSpace(record, {
            space: spaceOf(record),
            targetForm: overrideForm,
            keepFormOverride: Boolean(overrideForm),
          }).catch((err) =>
            console.log("[vrtti] materializing space-folder note on unlock failed:", id, err)
          );
          changed = true;
        }
        continue;
      }
      const fields = await unseal(record.sealed);
      if (!fields) continue;
      const metaEnc =
        record.enc ??
        (record.sync && typeof record.sync.spaceSeq === "number"
          ? { v: 1, preset: "space", spaceSeq: record.sync.spaceSeq }
          : undefined);
      applyMeta(record, { enc: metaEnc, sealed: record.sealed }, fields);
      if (
        !record.file &&
        record.trashedFile &&
        record.sync &&
        !isSystemRecord(record) &&
        !record.trashedAt &&
        !record.sync.tombstone
      ) {
        await restoreDiskPlacement(record, { space: spaceOf(record), persistRecord: true }).catch(
          (err) => console.log("[vrtti] materializing revived custom file on unlock failed:", id, err)
        );
      } else if (
        !record.file &&
        !record.spaceOverride?.place &&
        record.sync &&
        !isSystemRecord(record) &&
        !record.trashedAt &&
        !record.sync.tombstone &&
        !isEmpty(record) &&
        storageOf(spaceOf(record)).mode !== "app"
      ) {
        const overrideForm = record.spaceOverride?.form;
        await placeInSpace(record, {
          space: spaceOf(record),
          targetForm: overrideForm,
          keepFormOverride: Boolean(overrideForm),
        }).catch((err) =>
          console.log("[vrtti] materializing space-folder note on unlock failed:", id, err)
        );
      } else {
        await persist({ ...record });
      }
      if (record.files?.length && !record.trashedAt && !record.sync?.tombstone) {
        unsealedWithFiles.push(record);
      }
      changed = true;
    }
    if (unsealedWithFiles.length > 0) {
      void schedulePulledDownloads(unsealedWithFiles);
    }
    if (changed) emit("change");
  }

  /**
   * The space a synced record pushes to. The fallback covers a record from
   * before the v6 backfill, which a window of an older build can still
   * write; it is the same rule the backfill applies.
   * @param {BufferRecord} record @returns {string}
   */
  function spaceOf(record) {
    return record.sync?.space ?? (isSystemRecord(record) ? KEYRING_SPACE : DEFAULT_SPACE);
  }

  /** Records waiting for a push, keyring first. @returns {BufferRecord[]} */
  function dirtyRecords() {
    return [...buffers.values()]
      .filter((b) => {
        if (!b.sync?.dirty) return false;
        // System records and tombstones push regardless of body encryption.
        // Do NOT filter out `trashedAt`: a user-trashed note keeps `trashedAt`
        // while its `deleted` tombstone waits to push (§28).
        if (isSystemRecord(b) || b.sync.tombstone) return true;
        // Hold back untouched empty new notes until their first edit or title,
        // so opening "+" and closing never pushes an empty note to the space.
        if (b.sync.rev === 0 && isEmpty(b)) return false;
        // Plain synced files encrypt on the fly in pushPayload(). Legacy
        // pre-§27 plain in-app notes without a file still wait for sealSynced().
        return Boolean(b.enc || (b.kind === "file" && b.file));
      })
      // The keyring goes first: a document encrypted to a device the other end
      // has never heard of is unreadable there, and the device list is what
      // teaches it about that device (architecture.md §13.3).
      .sort((a, b) => Number(b.kind === "keyring") - Number(a.kind === "keyring"));
  }

  /**
   * A push of this record was accepted as `rev`.
   *
   * @param {string} id @param {number} rev
   * @param {number} [sentUpdatedAt] The record's updatedAt as it went out. The
   *   user can type while the request is in flight, and then the server holds
   *   an old text; comparing it here is what keeps that record dirty.
   * @param {number} [sentMtime] The file stamp of the body that went out
   *   (pushPayload): a file written since is text the server does not have.
   * @param {string} [sentKind] The `payload.kind` ("text" | "deleted" | "detached")
   *   that this HTTP push actually sent, so a tombstone queued while a text push
   *   was in flight is never settled before its own push lands (§28).
   * @param {number} [sentSpaceSeq] Wire space-log position encrypted in pushPayload()
   *   for a plain synced file so `record.sync.spaceSeq` advances accurately.
   * @param {string} [sentFirstLine] Fresh first line read from disk in pushPayload()
   *   for a plain synced file.
   */
  async function afterPush(
    id,
    rev,
    sentUpdatedAt,
    sentMtime,
    sentKind = "text",
    sentSpaceSeq,
    sentFirstLine
  ) {
    const record = buffers.get(id);
    if (!record || !record.sync) return;
    // For plain synced files, wait until the wire push succeeds before marking
    // rekey done, so old keys stay available if a 409 arrives first.
    if (sentKind === "text" && !record.enc && keyring.needsRekey(id)) {
      await keyring.rekeyDone([id], encryptedIds());
    }
    // A file never read on this device since the v5 migration has no stamp;
    // the push just read it, and that read is this device's last one. Without
    // this the guard below would keep the record dirty for ever.
    if (record.file && record.file.mtime === undefined && typeof record.content !== "string") {
      record.file.mtime = sentMtime;
    }
    const stillDirty = () =>
      (sentUpdatedAt !== undefined && record.updatedAt !== sentUpdatedAt) ||
      Boolean(record.file && record.file.mtime !== sentMtime);
    const owner = workspaces.ownerOf(id);
    if (owner && owner !== workspaces.id && (await workspaces.liveSet()).has(owner)) {
      // The owner keeps the record's books (architecture.md §14.3). This
      // copy follows in memory only, so the next push loop already sees the
      // rev; the owner's own persist brings the stored record.
      record.sync.rev = rev;
      if (sentSpaceSeq !== undefined && !record.enc) record.sync.spaceSeq = sentSpaceSeq;
      if (sentFirstLine !== undefined && !record.enc) record.firstLine = sentFirstLine;
      record.sync.dirty = stillDirty();
      post("pushed", {
        ws: owner,
        id,
        rev,
        sentUpdatedAt,
        sentMtime,
        sentKind,
        sentSpaceSeq,
        sentFirstLine,
      });
      return;
    }
    if (record.sync.tombstone && sentKind !== record.sync.tombstone) {
      // A text push was already in flight when the user trashed or detached
      // the note: advance `rev` so the tombstone pushes on top of it next,
      // and keep the tombstone dirty instead of settling early (§28).
      record.sync.rev = rev;
      record.sync.dirty = true;
      await persist({ ...record });
      emit("change");
      return;
    }
    // A tombstone push is the last thing this record ever says to the server.
    // A user-trashed note settles into 30-day local Trash once deleted lands;
    // an empty discard (or offline Delete permanently) is forgotten (§28).
    if (record.sync.tombstone === "deleted") {
      if (record.trashedAt) {
        delete record.sync;
        await persist({ ...record });
        emit("change");
        return;
      }
      return forget(id);
    }
    if (record.sync.tombstone) {
      if (record.sync.forget) return forget(id);
      return clearSync(id);
    }
    record.sync.rev = rev;
    if (sentSpaceSeq !== undefined && !record.enc) record.sync.spaceSeq = sentSpaceSeq;
    if (sentFirstLine !== undefined && !record.enc) record.firstLine = sentFirstLine;
    record.sync.dirty = stillDirty();
    if (!record.sync.dirty) delete record.sync.rewrap;
    await persist({ ...record });
    emit("change");
  }

  /**
   * Copy the pulled metadata onto a record. Absent means absent: a title
   * cleared on the other device has to be cleared here, not kept.
   *
   * The fields come from the sealed meta (§27). A device that could not open
   * it (locked) keeps its own fields and the sealed text, and unsealPending
   * applies them at the next unlock.
   * @param {BufferRecord} record @param {RecordMeta} meta
   * @param {SealedMeta | null} sealed `meta.sealed`, opened.
   */
  function applyMeta(record, meta, sealed) {
    const plainDisk = Boolean(record.file && !wantsEncryptedDisk(record));
    if (plainDisk) {
      // Plain synced disk file: keep `record.enc` undefined even though wire
      // revisions always carry `meta.enc`, and track wire `spaceSeq` on `sync`.
      delete record.enc;
      if (record.sync && typeof meta.enc?.spaceSeq === "number") {
        record.sync.spaceSeq = meta.enc.spaceSeq;
      }
    } else {
      // A row from before §27 says "all-devices", a preset that counts
      // recipients and so never asks for a re-encryption here. A synced note
      // is a space note now; seq 0 is below every log, so the next pass
      // encrypts it for the members of its space.
      if (meta.enc?.preset === "all-devices") record.enc = { v: 1, preset: "space", spaceSeq: 0 };
      else if (meta.enc !== undefined) record.enc = meta.enc;
      else delete record.enc;
    }
    if (meta.sealed && !sealed) {
      record.sealed = meta.sealed;
      return;
    }
    delete record.sealed;
    const fields = sealed ?? {};
    if (
      typeof fields.createdAt === "number" &&
      Number.isFinite(fields.createdAt) &&
      fields.createdAt > 0
    ) {
      record.createdAt = fields.createdAt;
    }
    if (typeof fields.title === "string" && fields.title) record.title = fields.title;
    else delete record.title;
    if (typeof fields.lang === "string") record.lang = fields.lang;
    else delete record.lang;
    if (fields.langSource === "auto" || fields.langSource === "user") record.langSource = fields.langSource;
    else delete record.langSource;
    if (fields.pin) record.pin = true;
    else delete record.pin;
    if (typeof fields.origin === "string" && fields.origin) record.origin = fields.origin;
    if (record.enc || record.sync) {
      if (typeof fields.line === "string") record.firstLine = fields.line;
      else if (record.enc) delete record.firstLine;
    } else {
      delete record.firstLine;
    }
    if (record.firstLine === undefined) delete record.firstLine;
    // The one field that is NOT "absent means absent": a missing list keeps
    // this device's own. sealMeta always sends it, so absent only means a
    // sealed meta from before the field; deleting here would switch the
    // note's languages back on, and nobody would see why.
    if (Array.isArray(fields.spellOff)) {
      const before = (record.spellOff ?? []).join();
      record.spellOff = fields.spellOff.filter((l) => l === "cs" || l === "en");
      if (record.spellOff.join() !== before) emit("spell", { id: record.id });
    }
    const prevDiskNames = new Map((record.files ?? []).map((f) => [f.id, f.diskName]));
    const prevFileSig = (record.files ?? []).map((f) => f.id).join(",");
    const incomingFiles = sanitizeAttachments(fields.files);
    if (incomingFiles.length > 0) {
      for (const f of incomingFiles) {
        const diskName = prevDiskNames.get(f.id);
        if (diskName) f.diskName = diskName;
      }
      record.files = incomingFiles;
    } else {
      delete record.files;
    }
    if ((record.files ?? []).map((f) => f.id).join(",") !== prevFileSig) {
      emit("files", { id: record.id });
    }
    // `kind` is deliberately not copied: it is per device. A doc that is
    // file-backed here stays file-backed, and one that arrived as scratch
    // stays scratch even if the other device has it on disk.
  }

  /**
   * Take the incoming version as current. The pull's rule for a file (§3,
   * §23): the incoming version wins. A file that changed under this device
   * forks its disk text first, then the file takes the incoming at once.
   * @param {BufferRecord} record @param {Change} change
   * @param {string} [forked] The text applyRemote already forked, so the
   *   same text is not forked twice.
   * @param {string} [incomingContent] Pre-decoded plaintext when adopting into
   *   a plain synced disk file.
   * @param {{ spaceChanged?: boolean }} [opts]
   */
  async function adoptRemote(record, change, forked, incomingContent, { spaceChanged = false, prevSpace } = {}) {
    const id = record.id;
    const incoming = incomingContent ?? change.content;
    if (incoming === null || incoming === undefined) {
      throw new Error("sync: missing content for text revision " + id);
    }
    // The pull replaces the text; a pending persist would write the old
    // working copy over it (applyRemote forked that copy already).
    dropTimers(id);
    const handle = handleFor(record);
    if (record.file && handle) {
      try {
        const disk = await movedOnDisk(record, handle);
        if (disk && disk.content !== incoming && disk.content !== forked) {
          await forkConflict(record, disk.content);
        }
      } catch {
        // Unreadable: there is no disk text this device can fork. The write
        // below fails the same way and holds the incoming as `unwritten`.
      }
    }
    record.content = incoming;
    delete record.pendingPull;
    // Set `record.sync` BEFORE applyMeta so applyMeta can record wire
    // `spaceSeq` on `record.sync` for plain synced files without being wiped.
    record.sync = {
      rev: change.rev,
      dirty: false,
      space: change.space ?? record.sync?.space ?? DEFAULT_SPACE,
    };
    applyMeta(record, change.meta || {}, await unseal(change.meta?.sealed));
    if (!record.enc && record.sync) {
      record.firstLine = firstLineTitle(incoming);
    }
    record.updatedAt = Date.now();
    // The decoded text belongs to the ciphertext this just replaced.
    liveDocs.delete(id);
    liveFirstLines.delete(record);
    plain.delete(id);
    if (spaceChanged) {
      // Another device moved this note to a different space: re-place it into
      // the new space's storage (moving/removing any old space-managed file and
      // clearing the old space's override).
      const targetSpace = spaceOf(record);
      const keepOldFile = Boolean(record.file && !record.file.spaceManaged);
      const wireCiphertext = change.meta?.enc ? (change.content ?? "") : undefined;
      const decodedText =
        incomingContent !== undefined
          ? incomingContent
          : !change.meta?.enc
            ? (change.content ?? "")
            : undefined;
      if (change.meta?.enc) record.enc = change.meta.enc;
      delete record.spaceOverride;
      try {
        await placeInSpace(record, {
          space: targetSpace,
          prevSpace,
          text: decodedText,
          wireCiphertext,
          keepOldFile,
          persistRecord: true,
        });
      } catch (err) {
        console.log("[vrtti] remote space move deferred to app storage:", id, err);
        if (record.file) {
          const oldFile = record.file;
          if (!keepOldFile && oldFile.spaceManaged && handle) {
            await removeFile(handle).catch((rmErr) => {
              if (!isNotFoundErr(rmErr)) {
                console.log("[vrtti] removing old space file on deferred move failed:", oldFile.name, rmErr);
              }
            });
          }
          await deleteHandleRecord(oldFile.handleId);
          delete record.file;
        }
        record.kind = "scratch";
        if (change.meta?.enc) {
          record.content = change.content ?? "";
          record.enc = change.meta.enc;
          if (record.sync) delete record.sync.spaceSeq;
        } else if (keyring.isUnlocked) {
          record.content = incoming;
          await sealForSpace(record, targetSpace).catch(() => {});
          if (record.sync) {
            record.sync.rev = change.rev;
            record.sync.dirty = false;
          }
        }
        delete record.spaceOverride;
        await persist({ ...record });
      }
      if (record.files?.length) schedulePulledDownloads([record]);
      if (isMyTab(id)) await announceReplace(record);
      else dropBody(record);
      emit("change");
      return;
    }
    // At once, not through a debounce: the pull has landed when the file
    // holds it (§23). A failure keeps the pulled text as `unwritten`.
    if (record.file) {
      await writeFileNow(record);
      if (record.file.spaceManaged) {
        const dir = await spaceDirHandle(spaceOf(record));
        if (dir) {
          await syncSpaceAttachmentsDir(dir, stemOfSpaceFile(record.file.name), record.files, {
            encrypted: wantsEncryptedDisk(record),
          }).catch(() => {});
        }
      }
    }
    await persist({ ...record });
    if (record.files?.length) schedulePulledDownloads([record]);
    if (isMyTab(id)) await announceReplace(record);
    // A Recent record keeps no body in memory (§23), unless it is held.
    else dropBody(record);
    emit("change");
  }

  /**
   * The keyring record is the one record that merges instead of forking
   * (architecture.md §13.3): a fork would split the device list in two, and
   * each device would then encrypt to half of the devices.
   *
   * The merge only adds (§26): the server's copy is a list of claims, and
   * which of them this device believes is the keyring's question, asked on
   * the merged list. Nothing here may pick a winner between two entries.
   * @param {BufferRecord | undefined} record  The local keyring record;
   *   applyRemote only calls this for KEYRING_ID, so it is never another one.
   * @param {Change} change
   */
  async function applyRemoteKeyring(record, change) {
    const remote = readKeyringContent({ content: change.content ?? "" });
    const merged = mergeKeyringContent(readKeyringContent(record), remote);
    const now = Date.now();
    const next = record ?? {
      id: KEYRING_ID,
      kind: /** @type {'keyring'} */ ("keyring"),
      content: "",
      createdAt: now,
      updatedAt: now,
    };
    next.content = JSON.stringify(merged);
    next.updatedAt = now;
    // Dirty exactly when the union added something the server does not have
    // (a device, an approval, a recovery key), so the other devices learn
    // about it. The remote goes through the same merge alone, so the two
    // strings differ only by what the local copy added (§21).
    next.sync = {
      rev: change.rev,
      dirty: JSON.stringify(merged) !== JSON.stringify(mergeKeyringContent(null, remote)),
      space: KEYRING_SPACE,
    };
    await putSystemRecord(next);
  }

  // ---- The shared settings on the wire (architecture.md §29) ---------------
  //
  // `sync.readers` of the settings record is the list of devices that can
  // open the server's current revision, as far as this device knows: the
  // list inside the revision it pulled last, or the list of its own last
  // push. It is one string, the age recipients sorted and joined by "\n".

  /**
   * The server's copy of the shared settings, pulled or handed back by a
   * refused push (409). The two copies merge entry by entry, the newer entry
   * wins (model/spellsettings.js), and no conflict copy is ever made: this
   * record has no text a user could lose.
   *
   * A revision this device cannot decrypt is kept, not dropped: the pull
   * position moves past it, so it would never come again. That is a locked
   * device, or a new device that the sender did not know yet.
   * @param {BufferRecord | undefined} record  The local settings record.
   * @param {Change} change
   */
  async function applyRemoteSettings(record, change) {
    if (change.kind !== "text" || typeof change.content !== "string") return;
    const now = Date.now();
    /** @type {BufferRecord} */
    const next = record ?? {
      id: SETTINGS_ID,
      kind: "shared-settings",
      content: JSON.stringify(emptySettings()),
      createdAt: now,
      updatedAt: now,
    };
    // Local changes keep their `dirty` until a merge below says otherwise.
    next.sync = { ...next.sync, rev: change.rev, dirty: next.sync?.dirty ?? false, space: KEYRING_SPACE };
    const opened = await openSettings(change.content);
    if (opened) mergeOpened(next, opened);
    else next.unread = change.content;
    await putSystemRecord(next);
  }

  /**
   * Merge a decrypted revision of the server into the record. The caller
   * stores the record.
   * @param {BufferRecord} record  With `sync` set.
   * @param {{ settings: import("./spellsettings.js").SpellSettings, readers: string }} opened
   */
  function mergeOpened(record, opened) {
    const text = JSON.stringify(mergeSettings(readSettings(record.content), opened.settings));
    // updatedAt moves only with the content: afterPush reads a moved stamp as
    // "changed while the push was in flight" and keeps the record dirty.
    if (text !== record.content) record.updatedAt = Date.now();
    record.content = text;
    delete record.unread;
    if (!record.sync) return;
    // Dirty exactly when this device holds something the server's copy
    // lacks. The remote goes through the same merge alone, so the two strings
    // differ only by what the local copy adds (as the keyring, §21).
    record.sync.dirty = text !== JSON.stringify(mergeSettings(emptySettings(), opened.settings));
    record.sync.readers = opened.readers;
  }

  /**
   * @param {string} content  An age file with the settings.
   * @returns {Promise<{ settings: import("./spellsettings.js").SpellSettings, readers: string } | null>}
   *   null when this device cannot decrypt it now.
   */
  async function openSettings(content) {
    let text;
    try {
      text = await codec.decode(content, codec.newEncMeta("space"), keyring);
    } catch (err) {
      if (err instanceof codec.LockedError) return null;
      throw err;
    }
    /** @type {string[]} */
    let readers = [];
    try {
      const list = JSON.parse(text)?.readers;
      if (Array.isArray(list)) readers = list.filter((r) => typeof r === "string");
    } catch {
      // Not JSON: readSettings below gives empty settings, and no readers
      // means "unknown", which the check in refreshSharedSettings repairs.
    }
    return { settings: readSettings(text), readers: readers.sort().join("\n") };
  }

  /**
   * Before each push round, two repairs:
   *
   * 1. Merge a kept revision that can be read now (the user unlocked).
   * 2. Mark the record for a push when a known device is not among the
   *    readers of the server's current revision. Without this a new device
   *    could not read the settings until the user next changed a rule or a
   *    word, which can be weeks.
   *
   * No push for step 2 while a revision is still unreadable here: this
   * device does not know what the server holds or for whom, and a new device
   * in the middle of its join would push an empty copy that only it can read.
   * The device that can read the revision does the repair. Two devices that
   * do not know each other would else answer each revision of the other with
   * a push of their own, without end.
   *
   * A change of the user on this device is another matter: it goes out on
   * top of the unreadable revision once the device is unlocked and its join
   * is done (sync/client.js, pushable), and that push ends the wait
   * (sharedSettingsPushed).
   */
  async function refreshSharedSettings() {
    const record = buffers.get(SETTINGS_ID);
    if (!record?.sync) return;
    if (record.unread) {
      const opened = await openSettings(record.unread);
      if (!opened) return;
      mergeOpened(record, opened);
      await putSystemRecord(record);
    }
    if (record.sync.dirty) return;
    const readers = new Set((record.sync.readers ?? "").split("\n"));
    // A subset test, not equality: a sender that knows more devices than
    // this one must not be "corrected" by a push that leaves them out.
    if (spaces.knownRecipients().every((recipient) => readers.has(recipient))) return;
    record.sync.dirty = true;
    await persist({ ...record });
  }

  /**
   * A push of the settings was accepted: its readers are the readers of the
   * server's current revision now.
   *
   * A kept revision (`unread`) goes: it is not the server's current revision
   * any more. An unlocked device pushed on top of it because no key of this
   * device opens it (sync/client.js, pushable). A device that could read it
   * has its entries, and merges them into the next revision when it pulls
   * this one. Kept, it would stop the repair of the readers for ever
   * (refreshSharedSettings), also for the devices that join later.
   * @param {string} readers  The value pushPayload returned.
   */
  async function sharedSettingsPushed(readers) {
    const record = buffers.get(SETTINGS_ID);
    if (!record?.sync || (record.sync.readers === readers && !record.unread)) return;
    record.sync.readers = readers;
    delete record.unread;
    await persist({ ...record });
  }

  // ---- Routing between windows (architecture.md §14.3) --------------------
  // The sync leader pulls for every window, but a buffer has one writer: its
  // owner. A change for a buffer another live window holds travels to it as
  // remote-change; the owner applies it with its own in-memory text (so the
  // fork-on-dirty rule sees real keystrokes) and answers remote-applied. No
  // answer within ROUTE_TIMEOUT means a frozen or vanished window, and the
  // leader applies the change itself; the owner then takes it as an external
  // replace when it wakes (adoptFromWindow).
  const ROUTE_TIMEOUT = 2000;
  /** @type {Map<string, () => void>} */
  const acks = new Map();

  on("remote-applied", ({ docId, rev }) => {
    acks.get(docId + "@" + rev)?.();
  });

  on("remote-change", ({ ws, change }) => {
    if (ws !== workspaces.id) return;
    applyRemote(change, { local: true })
      .catch((err) => console.log("[vrtti] routed change failed", err))
      .finally(() => post("remote-applied", { docId: change.docId, rev: change.rev }));
  });

  on("pushed", ({ ws, id, rev, sentUpdatedAt, sentMtime, sentKind, sentSpaceSeq, sentFirstLine }) => {
    if (ws === workspaces.id) {
      void afterPush(id, rev, sentUpdatedAt, sentMtime, sentKind, sentSpaceSeq, sentFirstLine);
    }
  });

  // Handshake for a newly booted Space Window claiming open tabs of `space`
  // from surviving windows (typically Main), so `window.open` runs synchronously
  // in the user gesture without releasing tabs beforehand (§28).
  /** @type {Map<string, (from: string, moved: string[]) => void>} */
  const claimWaiters = new Map();
  /** @type {string | null} */
  let initialSpaceBlankId = null;
  let claimedSpaceOnBoot = false;

  /** @param {string} addedId @param {string | null} [explicitBlankId] */
  async function dropInitialSpaceBlank(addedId, explicitBlankId = null) {
    const blankId = explicitBlankId ?? initialSpaceBlankId;
    if (!blankId || blankId === addedId) return;
    if (initialSpaceBlankId === blankId) initialSpaceBlankId = null;
    const blank = buffers.get(blankId);
    if (!blank || !isEmpty(blank) || saveTimers.has(blankId)) return;
    if (activeId === blankId) activate(addedId);
    emit("evict", { id: blankId });
    await workspaces.removeTab(blankId);
    await discard(blank);
  }

  /**
   * Adopt tabs whose holder answered `"claim-space-tabs"` after the 300 ms
   * startup wait already expired (e.g., Main was flushing a slow disk write).
   * Main released them right before posting, so adding them here keeps them
   * open in the Space Window instead of stranding them in the space drawer (§28).
   * @param {string[]} moved
   */
  async function adoptLateClaimedTabs(moved) {
    const valid = moved.filter((tabId) => {
      const b = buffers.get(tabId);
      return Boolean(b && !b.trashedAt && !b.sync?.tombstone && workspaces.ownerOf(tabId) === null);
    });
    if (!valid.length) return;
    await clearClosedAt(valid);
    for (const tabId of valid) {
      await workspaces.addTab(tabId);
      await dropInitialSpaceBlank(tabId);
    }
    if (!activeId || !workspaces.current().tabs.includes(activeId)) {
      activate(valid[0]);
    }
    emit("change");
  }

  on("claimed-space-tabs", ({ reqId, to, from, moved }) => {
    const waiter = claimWaiters.get(reqId);
    if (waiter) {
      waiter(from, moved);
      return;
    }
    if (to !== workspaces.id || workspaces.isDissolved || !Array.isArray(moved) || !moved.length) {
      return;
    }
    void adoptLateClaimedTabs(moved);
  });

  on("claim-space-tabs", ({ space, reqId, to }) => {
    if (workspaces.isDissolved || !space) return;
    const moved = openBuffers()
      .filter((b) => b.sync?.space === space && !b.trashedAt && !b.sync.tombstone)
      .map((b) => b.id);
    if (!moved.length) {
      post("claimed-space-tabs", { reqId, to, from: workspaces.id, moved: [] });
      return;
    }
    void (async () => {
      await flushAll();
      // If the claiming Space Window dissolved while flushAll() ran, keep the tabs.
      if (to && !workspaces.all().some((w) => w.id === to)) return;
      await releaseTabs(moved);
      post("claimed-space-tabs", { reqId, to, from: workspaces.id, moved });
    })();
  });

  /**
   * The live Space Window owning `space`, or null (§28).
   * @param {string} space @returns {Promise<string | null>}
   */
  async function liveSpaceWindow(space) {
    if (!space || space === KEYRING_SPACE) return null;
    const owner = workspaces.spaceOwner(space);
    if (!owner) return null;
    return (await workspaces.liveSet()).has(owner) ? owner : null;
  }

  /**
   * Which live window should apply a pulled change: the buffer's owner, a live
   * Space Window for the note's space, or main for a new note in an "Open as
   * tabs" space. Unknown notes in "Keep in drawer" ("list") spaces without a
   * live Space Window return null so the leader stores them closed.
   * null means this window.
   * @param {string} id @param {BufferRecord | undefined} record @param {RecordMeta} meta
   * @param {string | null} spaceWin @param {string} [space]
   */
  async function routeTarget(id, record, meta, spaceWin, space) {
    // No window owns a system record: the window that pulled it applies it.
    if (id === KEYRING_ID || id === SETTINGS_ID) return null;
    const owner = workspaces.ownerOf(id);
    const unknownTarget =
      spaceWin ?? (space && spaces.modeOf(space) === "list" ? null : MAIN_WORKSPACE);
    const target = owner ?? (record ? null : unknownTarget);
    if (!target || target === workspaces.id) return null;
    return (await workspaces.liveSet()).has(target) ? target : null;
  }

  /**
   * @param {string} target @param {Change} change
   * @returns {Promise<boolean>} true when the target applied it
   */
  function deliverRemote(target, change) {
    return new Promise((resolve) => {
      const key = change.docId + "@" + change.rev;
      const timer = setTimeout(() => {
        acks.delete(key);
        resolve(false);
      }, ROUTE_TIMEOUT);
      acks.set(key, () => {
        clearTimeout(timer);
        acks.delete(key);
        resolve(true);
      });
      post("remote-change", { ws: target, change });
    });
  }

  /**
   * Apply one pulled change (architecture.md §13.6). The sync client feeds
   * these in seq order and decides nothing itself.
   * @param {Change} change
   * @param {{local?: boolean}} [options] local: apply here whatever the
   *   ownership says (the receiving end of remote-change).
   */
  async function applyRemote(change, options = {}) {
    if (!change || !change.docId) return;
    const id = change.docId;
    const record = buffers.get(id);
    // Our own echo, or a row already applied. rev is per document and only
    // grows, so this one test covers both.
    if (record && record.sync && change.rev <= record.sync.rev) return;

    const meta = change.meta || {};
    // An old server sends no space; every row it holds is from before spaces,
    // so it is `personal` (§25). Set on the change itself, so a routed copy,
    // adoptRemote and createFromChange all read the same value. This is the
    // one door for pulls, 409s and routed changes alike.
    change.space ??= DEFAULT_SPACE;
    const space = change.space;
    // The keyring is the one record under the one fixed id, and no row is
    // the keyring because it says so (architecture.md §26). A row with
    // `meta.kind` "keyring" under another id used to reach applyRemoteKeyring
    // with no local record beside it, so one such row replaced the whole
    // device list. No device writes one; it is dropped, not opened as a note.
    const isKeyring = id === KEYRING_ID;
    if (!isKeyring && meta.kind === "keyring") return;
    // The shared settings are the second record under a fixed id, in the
    // same space (§29). The rest of this function is about notes, so both
    // records leave it early, below.
    const isSettings = id === SETTINGS_ID;
    const isSystem = isKeyring || isSettings;
    // The same rule for the space. Every device writes `keyring`, a removed
    // one too, and the server skips its plain-text check there (§27), so a
    // note in it would open as a readable tab on each device. The server
    // refuses such a row; this drops one from a server that did not.
    if ((space === KEYRING_SPACE) !== isSystem) return;

    // Settled local Trash is an offline backup with sync off (§28): never let
    // a remote change mutate it or mix `trashedAt` with a live `sync`.
    if (record && !isSystem && record.trashedAt && !record.sync) return;

    const spaceWin = isSystem ? null : await liveSpaceWindow(space);

    if (!record && !isSystem) {
      const mode = spaces.modeOf(space);
      if (mode === undefined || change.kind !== "text") {
        // Not a space of this device (the note moved away, §27), or a
        // tombstone for an unknown id: nothing is stored.
        return;
      }
    }

    if (!options.local) {
      const target = await routeTarget(id, record, meta, spaceWin, space);
      if (target && (await deliverRemote(target, change))) return;
    }
    // The keyring is never a stub and never detached by space: every device
    // receives `keyring`, whatever its settings say.
    if (isKeyring) {
      return applyRemoteKeyring(record, change);
    }
    if (isSettings) {
      return applyRemoteSettings(record, change);
    }

    // The note moved to a space this device is not a member of (§27): the
    // device lost it, and its copy goes to the local trash. The server sends
    // such a row without content, so there is nothing to adopt anyway. It
    // reaches a known record as a pulled row (prev_space) and as the
    // `current` of a 409.
    if (record && spaces.modeOf(space) === undefined) {
      if (!record.sync) return;
      return trashNote(id);
    }

    // A tombstone never applies to a record that was just attached by hand
    // (rev 0 = never pushed). The user's "Sync" click happened after that row
    // was written, so the row is either this device's own detach echoing back
    // or another device's delete from before the click. Applying it would make
    // the click silently undo itself, and the push right behind this pull puts
    // a text revision on top of the tombstone anyway.
    const freshAttach = Boolean(record && record.sync && record.sync.rev === 0);
    if ((change.kind === "deleted" || change.kind === "detached") && freshAttach) {
      return;
    }
    // Separate empty discard (or offline Delete permanently) from user trash (§28).
    const emptyDiscard = isEmptyDiscard(record);
    const userTrashed = isUserTrashed(record);

    if (change.kind === "deleted") {
      // A record without `sync` is a local document, whatever the server
      // thinks: a copy kept after a detach must survive a later delete
      // elsewhere. Same rule as the detached branch below.
      if (!record || !record.sync) return;
      return trashNote(id);
    }

    if (change.kind === "detached") {
      if (!record || !record.sync) return;
      // "Stop syncing" is not "delete" (architecture.md §3): the text stays,
      // as a local document. Reset closedAt on closed notes so the 30-day
      // Recent clock starts from detach, not from an old tab close (§28).
      delete record.sync;
      delete record.pendingPull;
      if (!record.trashedAt && !workspaces.openSet().has(id)) {
        record.closedAt = Date.now();
      }
      await persist({ ...record });
      emit("change");
      return;
    }

    if (!record) {
      // Open in a live Space Window if one owns its space, or in main when the
      // space uses "Open as tabs". "Keep in drawer" ("list") stores the full
      // note closed in the drawer without adding a tab.
      const mode = spaces.modeOf(space);
      const targetWs = spaceWin ?? (mode === "tab" ? MAIN_WORKSPACE : null);
      await createFromChange(change, targetWs);
      return;
    }

    const prevSpace = record.sync ? spaceOf(record) : undefined;
    const spaceChanged = Boolean(record.sync && prevSpace && prevSpace !== space && !userTrashed);
    if (
      spaceChanged &&
      !keyring.isUnlocked &&
      (Boolean(record.file?.spaceManaged) || storageOf(space).mode !== "app")
    ) {
      if (!record.pendingPull || change.rev > record.pendingPull.rev) {
        record.pendingPull = change;
        await persist({ ...record });
        emit("change");
      }
      return;
    }

    // Plain synced disk file: wire revisions carry age ciphertext while disk
    // stays readable UTF-8. While passphrase-locked, stage the revision in
    // IndexedDB (`pendingPull`) without touching disk; once unlocked, decrypt
    // to UTF-8 before running conflict comparisons and disk writes.
    let incomingContent = change.content ?? "";
    const plainDiskPull = Boolean(
      record.file && !wantsEncryptedDisk(record) && change.meta?.enc && typeof change.content === "string"
    );
    if (plainDiskPull) {
      if (!keyring.isUnlocked) {
        if (!record.pendingPull || change.rev > record.pendingPull.rev) {
          record.pendingPull = change;
          await persist({ ...record });
          emit("change");
        }
        return;
      }
      try {
        incomingContent = await codec.decode(change.content ?? "", change.meta.enc, keyring);
      } catch (err) {
        if (!keyring.isUnlocked) {
          if (!record.pendingPull || change.rev > record.pendingPull.rev) {
            record.pendingPull = change;
            await persist({ ...record });
            emit("change");
          }
          return;
        }
        console.log("[vrtti] plain synced pull could not be decrypted:", id, err);
        if (record.pendingPull) {
          delete record.pendingPull;
          await persist({ ...record });
        }
        return;
      }
    }

    /** @type {string | undefined} */
    let forked;
    if (record.sync) {
      // The incoming version wins and the local text forks. Nothing is lost
      // and nothing prompts (architecture.md §3). Dirty here is also a
      // keystroke still in its debounce, or a file write that failed: text
      // the push has not seen yet (§23).
      // A pending re-encryption (rewrap) is no text of the user's: the
      // incoming version is encrypted for the members too, by the device
      // that won the race. On an offline user-trash, `priorDirty` records
      // whether unsent edits existed before the trash: fork those so offline
      // edits are never lost when a remote edit revives the note (§28).
      const dirty = userTrashed
        ? Boolean(record.sync.priorDirty)
        : (record.sync.dirty && !record.sync.rewrap) ||
          saveTimers.has(id) ||
          Boolean(record.file?.unwritten);
      if (dirty && !emptyDiscard) materialize(id);
      if (dirty && !emptyDiscard && typeof record.content === "string") {
        if (!plainDiskPull || record.content !== incomingContent) {
          forked = record.content;
          await forkConflict(record, record.content, record.enc ? plain.get(id) : undefined);
        }
      } else if (dirty && !emptyDiscard && record.file) {
        // A Recent file the leader found changed (stampRecentFiles): the
        // edit is on disk only, and the stamp already moved, so the disk
        // check in adoptRemote cannot see it. Its text forks from the file.
        const local = await body(id).catch((err) => {
          if (!(err instanceof UnavailableError)) throw err;
          return undefined;
        });
        if (local !== undefined && local !== incomingContent) {
          forked = local;
          await forkConflict(record, local);
        }
      }
    } else {
      // Detached here, then edited on either side. Re-attaching must not drop
      // the local text; equal content needs no fork, which is what makes a
      // detach and re-attach round trip quietly.
      let local;
      try {
        local = await body(id);
      } catch (err) {
        // The file cannot be read: its text is still on disk, untouched by
        // this, and the write in adoptRemote fails the same way and holds
        // the incoming as `unwritten`. Adopt without a fork.
        if (!(err instanceof UnavailableError)) throw err;
      }
      if (local !== undefined && local !== incomingContent) {
        forked = local;
        await forkConflict(record, local);
      }
    }
    if (userTrashed) {
      // Newer remote edit beats this device's unsent offline trash (§28).
      delete record.trashedAt;
      delete record.originSpace;
      delete record.closedAt;
      if (prevSpace && prevSpace !== space) delete record.spaceOverride;
    }
    await adoptRemote(record, change, forked, plainDiskPull ? incomingContent : undefined, {
      spaceChanged,
      prevSpace,
    });
    if (userTrashed) {
      const revivedSpace = spaceOf(record);
      if (spaceWin) {
        await workspaces.addTab(id, spaceWin);
      } else if (spaces.modeOf(revivedSpace) === "tab") {
        await workspaces.addTab(id, MAIN_WORKSPACE);
      }
      // Write revived file back to disk (space folder or custom-file override)
      // through the shared restoreDiskPlacement helper.
      await restoreDiskPlacement(record, {
        space: revivedSpace,
        wireCiphertext: change.meta?.enc ? (change.content ?? "") : undefined,
        persistRecord: true,
      });
      if (isMyTab(id) && record.file) await announceReplace(record);
      emit("change");
      // In "Keep in drawer" ("list") mode without a live Space Window, the
      // revived note stays closed in the space drawer with its full body.
    }
  }

  /**
   * Place a newly created remote record into its space folder right away when
   * the space is folder-backed and the keyring is unlocked. While locked (or
   * if the folder is unreachable / courier note is unreadable), keeps the
   * encrypted note safely in IndexedDB until unlock/retry.
   * @param {BufferRecord} created
   * @param {Change} change
   * @param {Set<string>} [existingLower]
   * @param {boolean} [persistRecord]
   */
  async function placeNewRemoteInSpace(created, change, existingLower, persistRecord = false) {
    const space = spaceOf(created);
    const cfg = storageOf(space);
    if (cfg.mode === "app" || !keyring.isUnlocked) return;
    let decoded;
    if (change.meta?.enc) {
      decoded = await codec.decode(change.content ?? "", change.meta.enc, keyring).catch(() => undefined);
    } else {
      decoded = change.content ?? "";
    }
    // Plain folder requires decrypted UTF-8; an unreadable courier note stays
    // encrypted in IndexedDB instead of failing or writing armor to `.md`.
    if (cfg.mode === "folder-plain" && decoded === undefined) return;
    try {
      await placeInSpace(created, {
        space,
        text: decoded,
        wireCiphertext: change.meta?.enc ? (change.content ?? "") : undefined,
        existingLower,
        persistRecord,
        // Keep the working copy until createFromChange / applyRemoteBatch
        // attaches the workspace tab; those callers drop closed bodies after.
        dropIfClosed: false,
      });
    } catch (err) {
      console.log("[vrtti] remote space-folder write deferred:", created.id, err);
    }
  }

  /**
   * A synced record from a server row this device has no record for: the
   * unknown-id branch of applyRemote. When `ws` is null or omitted ("Keep in
   * drawer" without a live Space Window), stores the full closed note with no
   * tab.
   * @param {Change} change @param {string | null} [ws] The workspace that gets the tab.
   * @returns {Promise<BufferRecord>}
   */
  async function createFromChange(change, ws = null) {
    const id = change.docId;
    const existing = buffers.get(id);
    if (existing) return existing;
    if (change.content === null || change.content === undefined) {
      throw new Error("sync: missing content for text revision " + id);
    }
    /** @type {BufferRecord} */
    const created = {
      id,
      content: change.content,
      createdAt: Date.now(),
      // The other device's clock: it is what the row's age should show, and
      // this device never saw the document before now.
      updatedAt: change.clientTime || Date.now(),
      sync: { rev: change.rev, dirty: false, space: change.space ?? DEFAULT_SPACE },
    };
    applyMeta(created, change.meta || {}, await unseal(change.meta?.sealed));
    buffers.set(id, created);
    await placeNewRemoteInSpace(created, change, undefined, false);
    await persist({ ...created });
    if (ws) await workspaces.addTab(id, ws);
    if (!isMyTab(id)) dropBody(created);
    if (created.files?.length) schedulePulledDownloads([created]);
    emit("change");
    return created;
  }

  /**
   * Apply a page of pulled `/api/changes` rows, committing new records and
   * workspace tab additions in one IndexedDB transaction per batch
   * (`applySyncBatch`) and emitting `"change"` once per page instead of
   * 200-400 times (H4).
   * @param {Change[]} changes
   */
  async function applyRemoteBatch(changes) {
    if (!Array.isArray(changes) || changes.length === 0) return;

    // Stage fast-path creations in local maps until IndexedDB commits.
    // Mutating `buffers` or `workspaces` before `applySyncBatch` succeeds
    // would leave unpersisted `rev`s in memory if a page fails mid-way,
    // causing the retry from the old cursor to skip them.
    /** @type {Map<string, BufferRecord>} */
    const stagedBuffers = new Map();
    /** @type {Map<string, string[]>} */
    const stagedTabsByWs = new Map();

    /** @param {string} id */
    const effectiveBuffer = (id) => stagedBuffers.get(id) ?? buffers.get(id);

    const flushStaged = async () => {
      if (stagedBuffers.size === 0 && stagedTabsByWs.size === 0) {
        return;
      }
      for (const [id, created] of stagedBuffers) {
        const live = buffers.get(id);
        if (live && live.sync && created.sync && live.sync.rev >= created.sync.rev) {
          stagedBuffers.delete(id);
        }
      }
      /** @type {import("./workspace.js").PreparedWorkspaceTabs[]} */
      const preparedWorkspaces = [];
      for (const [wsId, ids] of stagedTabsByWs) {
        const prep = await workspaces.prepareAddTabs(ids, wsId);
        if (prep) preparedWorkspaces.push(prep);
      }
      const putWorkspaces = preparedWorkspaces.map((p) => p.record);
      const committedBuffers = [...stagedBuffers.values()];
      const putBuffers = committedBuffers.map((b) =>
        b.file && !b.file.unwritten ? withoutBody(b) : { ...b }
      );

      await applySyncBatch({ putBuffers, putWorkspaces });

      stagedBuffers.clear();
      stagedTabsByWs.clear();

      for (const created of committedBuffers) buffers.set(created.id, created);
      for (const row of putBuffers) postBuffer(row);
      for (const prep of preparedWorkspaces) {
        await workspaces.commitPreparedWorkspace(prep);
      }
      // Drop in-memory bodies for newly pulled closed notes AFTER workspace
      // tabs commit so open tabs in this window keep their working copy.
      const withFiles = [];
      for (const created of committedBuffers) {
        if (!isMyTab(created.id)) dropBody(created);
        if (created.files?.length) withFiles.push(created);
      }
      if (withFiles.length > 0) schedulePulledDownloads(withFiles);
      emit("change");
    };

    /** @type {Map<string, string | null>} */
    const spaceWindows = new Map();
    /** @param {string} space */
    const cachedSpaceWin = async (space) => {
      if (space === KEYRING_SPACE) return null;
      if (!spaceWindows.has(space)) {
        spaceWindows.set(space, await liveSpaceWindow(space));
      }
      return spaceWindows.get(space) ?? null;
    };

    // Cache directory listings once per folder-backed space per batch so
    // pulling many notes into one space folder does a single listDirectory.
    /** @type {Map<string, Set<string> | null>} */
    const folderLowerSets = new Map();
    /** @param {string} space */
    const cachedLowerSet = async (space) => {
      if (!folderLowerSets.has(space)) {
        const dir = await spaceDirHandle(space);
        if (dir && (await isDirectoryReachable(dir))) {
          folderLowerSets.set(space, await folderLowerNames(dir).catch(() => null));
        } else {
          folderLowerSets.set(space, null);
        }
      }
      return folderLowerSets.get(space) ?? undefined;
    };

    for (const change of changes) {
      if (!change || !change.docId) continue;
      const id = change.docId;
      const record = effectiveBuffer(id);
      if (record && record.sync && change.rev <= record.sync.rev) continue;

      const meta = change.meta || {};
      change.space ??= DEFAULT_SPACE;
      const space = change.space;
      const isKeyring = id === KEYRING_ID;
      if (!isKeyring && meta.kind === "keyring") continue;
      // The same guards as applyRemote, which must stay in step with these:
      // the keyring space holds two system records, the keyring and the
      // shared settings (§29). Neither takes a fast path; both go to
      // applyRemote at the end of the loop. A guard here that knows only the
      // keyring drops every pulled revision of the settings without a trace.
      const isSystem = isKeyring || id === SETTINGS_ID;
      if ((space === KEYRING_SPACE) !== isSystem) continue;
      if (record && !isSystem && record.trashedAt && !record.sync) continue;

      const spaceWin = await cachedSpaceWin(space);

      if (!record && !isSystem) {
        const mode = spaces.modeOf(space);
        if (mode === undefined || change.kind !== "text") {
          continue;
        }
        // Fast path: brand-new synced text record handled by this window.
        // "Keep in drawer" ("list") without a live Space Window stores the full
        // note closed without adding a tab.
        const targetWs = spaceWin ?? (mode === "tab" ? MAIN_WORKSPACE : null);
        const routed = await routeTarget(id, undefined, meta, spaceWin, space);
        if (!routed && change.content !== null && change.content !== undefined) {
          /** @type {BufferRecord} */
          const created = {
            id,
            content: change.content,
            createdAt: Date.now(),
            updatedAt: change.clientTime || Date.now(),
            sync: { rev: change.rev, dirty: false, space: change.space ?? DEFAULT_SPACE },
          };
          applyMeta(created, change.meta || {}, await unseal(change.meta?.sealed));
          if (storageOf(space).mode !== "app" && keyring.isUnlocked) {
            const lowerSet = await cachedLowerSet(space);
            if (lowerSet) await placeNewRemoteInSpace(created, change, lowerSet, false);
          }
          stagedBuffers.set(id, created);
          if (targetWs) {
            let wsTabs = stagedTabsByWs.get(targetWs);
            if (!wsTabs) {
              wsTabs = [];
              stagedTabsByWs.set(targetWs, wsTabs);
            }
            wsTabs.push(id);
          }
          continue;
        }
      }

      // Complex or existing-record case (keyring, conflict, tombstone, routed
      // window): flush staged batch first so seq ordering holds, then delegate
      // to applyRemote.
      await flushStaged();
      await applyRemote(change);
    }

    await flushStaged();
  }

  /**
   * This device lost a space (architecture.md §27): it removed itself, a
   * member removed it, or the server no longer gives it the space. Each note
   * of the space goes into the local trash, and the space's stubs go. The
   * leader runs this for every window; a record another window holds as a
   * tab reaches that window as a `buffer` message with `trashedAt`, and
   * adoptFromWindow closes the tab there.
   * @param {string} space
   */
  /**
   * The spaces of the synced notes and the stubs this device holds, the
   * keyring's apart. The sync client compares them with the spaces it is a
   * member of (§27).
   * @returns {Set<string>}
   */
  function heldSpaces() {
    const held = new Set();
    for (const record of buffers.values()) {
      if (record.sync && !isSystemRecord(record)) held.add(spaceOf(record));
    }
    return held;
  }

  async function loseSpace(space) {
    // Dissolve any dedicated Space Window FIRST (with `silent: true`) so
    // `isDissolved` stops it from writing its workspace record back during
    // `trashNote`, while keeping the window alive until the loop finishes in
    // case the Space Window itself is the sync leader (§28).
    const owner = workspaces.spaceOwner(space);
    if (owner) await workspaces.dissolve(owner, { silent: true });
    for (const record of [...buffers.values()]) {
      // The keyring's space is received by every device, always.
      if (!record.sync || isSystemRecord(record) || spaceOf(record) !== space) continue;
      await trashNote(record.id);
    }
    const prevStorage = storageOf(space);
    await spaces.clearSpaceStorage?.(space);
    if (prevStorage.handleId) {
      spaceDirs.delete(prevStorage.handleId);
      await deleteHandle(prevStorage.handleId);
      post("file-handle", { kind: "delete", id: prevStorage.handleId });
    }
    emit("change");
    if (owner) {
      if (owner === workspaces.id) emit("space-window-close", { id: owner });
      else post("close-window", { ws: owner });
    }
  }

  /**
   * Claim open tabs of `space` from surviving windows plus closed local copies
   * when a new Space Window boots for the first time (`initSpace: true`, §28).
   * @param {string} space
   * @returns {Promise<string[]>}
   */
  async function claimSpaceTabs(space) {
    claimedSpaceOnBoot = true;
    const holders = workspaces
      .all()
      .filter(
        (w) =>
          w.id !== workspaces.id &&
          w.tabs.some((tabId) => {
            const b = buffers.get(tabId);
            return Boolean(b && b.sync?.space === space && !b.trashedAt && !b.sync.tombstone);
          })
      )
      .map((w) => w.id);

    /** @type {string[]} */
    let claimed = [];
    if (holders.length > 0) {
      const live = await workspaces.liveSet();
      for (const w of holders) {
        if (!live.has(w)) await workspaces.dissolve(w, { silent: true });
      }
      const pending = new Set(holders.filter((w) => live.has(w)));
      if (pending.size > 0) {
        claimed = await new Promise((resolve) => {
          /** @type {string[]} */
          const collected = [];
          const reqId = crypto.randomUUID();
          const finish = () => {
            clearTimeout(timer);
            claimWaiters.delete(reqId);
            resolve(collected);
          };
          const timer = setTimeout(finish, 300);
          claimWaiters.set(reqId, (from, moved) => {
            if (Array.isArray(moved)) collected.push(...moved);
            pending.delete(from);
            if (pending.size === 0) finish();
          });
          post("claim-space-tabs", { space, reqId, to: workspaces.id });
        });
      }
    }
    const closed = closedSpaceBuffers(space).map((b) => b.id);
    const tabs = [...new Set([...claimed, ...closed])];
    if (tabs.length) await clearClosedAt(tabs);
    return tabs;
  }

  /**
   * Release tabs from the calling window before handing them to a new Space
   * Window so resolveDoubleTake sees zero overlap (§28).
   * @param {string[]} ids
   */
  async function releaseTabs(ids) {
    if (!ids.length) return;
    const drop = new Set(ids);
    const tabs = workspaces.current().tabs;
    const oldIndex = activeId ? tabs.indexOf(activeId) : 0;
    const visibleBefore = openBuffers().filter(isTabVisible);
    const oldVisIndex = activeId ? visibleBefore.findIndex((b) => b.id === activeId) : 0;
    // Materialize any live Text rope before dropping theworking copy and
    // evicting the cached EditorState.
    for (const id of ids) materialize(id);
    for (const id of ids) {
      const record = buffers.get(id);
      emit("evict", { id });
      if (record) dropBody(record);
    }
    await workspaces.removeTabs(ids);
    if (activeId && drop.has(activeId)) {
      activeId = null;
      const next = nextOpenTab(oldIndex, oldVisIndex);
      if (next) activate(next.id);
      else await create();
    }
    emit("change");
  }

  /** Clear `closedAt` on records moving into a Space Window. @param {string[]} ids */
  async function clearClosedAt(ids) {
    for (const id of ids) {
      const record = buffers.get(id);
      if (!record || !record.closedAt) continue;
      delete record.closedAt;
      await persist({ ...record });
    }
  }

  /**
   * The whole job of a note leaving this device for the trash (§22, §27, §28): a
   * text not pushed yet survives as a local copy, the tab closes, another
   * note takes the screen, and the record goes to the trash, or away for good
   * when there is nothing in it. One door for a `deleted` tombstone, a move
   * to a space this device is not in, and the loss of a space.
   * @param {string} id
   */
  async function trashNote(id) {
    const record = buffers.get(id);
    if (!record) return;
    const emptyDiscard = isEmptyDiscard(record);
    const userTrashed = isUserTrashed(record);
    const dirty = Boolean(record.sync?.dirty && !record.sync.rewrap) || saveTimers.has(id);
    const space = record.sync ? spaceOf(record) : undefined;
    // The text, not the ciphertext: a lost note may be encrypted for members
    // this device is not one of any more, but what it typed is in memory.
    materialize(id);
    const typed = record.enc ? plain.get(id) : undefined;
    dropTimers(id);

    // For a file-backed note, read the body and remove the disk file inside
    // try/catch so an unmounted drive or missing browser gesture never stalls
    // the sync pull cursor or loseSpace().
    /** @type {string | undefined} */
    let rawContent = typeof record.content === "string" ? record.content : undefined;
    /** @type {BufferRecord["trashedFile"]} */
    let trashedFile;
    /** @type {string | undefined} */
    let dropHandleId;

    if (record.file) {
      const handle = handleFor(record);
      if (rawContent === undefined && handle) {
        try {
          rawContent = await body(id);
        } catch (err) {
          console.log("[vrtti] trashNote could not read file before delete:", id, err);
        }
      }
      const form = wantsEncryptedDisk(record) ? "enc" : "plain";
      if (record.file.spaceManaged) {
        trashedFile = { kind: "space", name: record.file.name, form };
        dropHandleId = record.file.handleId;
      } else {
        trashedFile = {
          kind: "custom",
          handleId: record.file.handleId,
          name: record.file.name,
          ...(record.file.path ? { path: record.file.path } : {}),
          form,
        };
      }
      if (record.file.spaceManaged && record.files?.length && space) {
        const dir = await spaceDirHandle(space);
        if (dir) {
          await sealSpaceAttachmentsToIdb(dir, stemOfSpaceFile(record.file.name), record.files, {
            encrypted: wantsEncryptedDisk(record),
            onServer: Boolean(record.sync && record.sync.rev > 0),
          }).catch(() => {});
        }
      }
      if (handle && canRemoveFile(handle)) {
        try {
          await removeFile(handle);
        } catch (err) {
          if (!isNotFoundErr(err)) {
            console.log("[vrtti] trashNote could not delete file on disk:", id, err);
          }
        }
      }
      if (record.file.spaceManaged && record.files?.length && space) {
        const dir = await spaceDirHandle(space);
        if (dir) {
          await removeEntry(dir, stemOfSpaceFile(record.file.name), {
            recursive: true,
            ignoreMissing: true,
          }).catch(() => {});
        }
      }
    }

    // Skip forking if this device already trashed or discarded the note.
    if (dirty && !emptyDiscard && !userTrashed && (typed !== undefined || rawContent !== undefined)) {
      await forkConflict(record, rawContent ?? "", typed);
    }
    if (isEmpty(record) || emptyDiscard) {
      await forget(id);
      await closeHere(id);
      return;
    }

    if (dropHandleId) await deleteHandleRecord(dropHandleId);
    if (trashedFile) {
      record.trashedFile = trashedFile;
      delete record.file;
      record.kind = "scratch";
      diskFailed.delete(id);
    }
    if (rawContent !== undefined) {
      const sealed = await sealTrashBody(record, rawContent, space);
      record.content = sealed.content;
      if (sealed.enc) record.enc = sealed.enc;
      else delete record.enc;
      if (sealed.firstLine !== undefined) record.firstLine = sealed.firstLine;
    } else if (!record.file && typeof record.content !== "string") {
      record.content = "";
    }
    await trash(record);
    await closeHere(id);
  }

  /**
   * Take a record that is gone or trashed out of this window: the tab, the
   * editor state, and the screen. @param {string} id
   */
  async function closeHere(id) {
    const tabs = workspaces.current().tabs;
    const index = tabs.indexOf(id);
    const visibleBefore = openBuffers().filter(isTabVisible);
    const visIndex = visibleBefore.findIndex((b) => b.id === id);
    const record = buffers.get(id);
    if (record) dropBody(record);
    emit("evict", { id });
    if (index >= 0) await workspaces.removeTab(id);
    if (id === activeId) {
      // Null first, so the next activate() parks nothing into a record that
      // no longer exists (same rule as close()).
      activeId = null;
      const next = nextOpenTab(Math.max(index, 0), Math.max(visIndex, 0));
      if (next) activate(next.id);
      else if (!workspaces.isDissolved) await create();
    }
    emit("change");
  }

  /**
   * "Move to <space>" (architecture.md §27): the note is encrypted for the
   * members of the new space and pushed with it. The server records the old
   * space, so its members learn that the note left. Only to a space of this
   * device: a move away from all of its own spaces is a loss, never a click.
   * @param {string} id @param {string} space @returns {Promise<boolean>}
   */
  async function move(id, space) {
    const record = buffers.get(id);
    if (!record || !record.sync || record.sync.tombstone || record.sync.space === space) return false;
    if (spaces.modeOf(space) === undefined) return false;
    const pending = saveTimers.has(id);
    dropTimers(id);
    if (pending) await persistNow(id);
    materialize(id);
    const text = record.enc ? await plainOf(record, await body(id)) : await body(id);
    if (text === undefined) throw new Error("move: this note cannot be read here");
    const beforeSpace = record.sync.space;
    const beforeSpaceSeq = record.sync.spaceSeq;
    const beforeEnc = record.enc ? { ...record.enc } : undefined;
    const beforeOverride = record.spaceOverride;
    record.sync.space = space;
    record.sync.dirty = true;
    delete record.sync.rewrap;
    delete record.sync.spaceSeq;
    if (record.enc) delete record.enc.spaceSeq;
    delete record.spaceOverride;
    try {
      await placeInSpace(record, {
        space,
        prevSpace: beforeSpace,
        text,
        forcePlaintextDirty: true,
        keepOldFile: Boolean(record.file && !record.file.spaceManaged),
      });
    } catch (err) {
      record.sync.space = beforeSpace;
      if (beforeSpaceSeq !== undefined) record.sync.spaceSeq = beforeSpaceSeq;
      else delete record.sync.spaceSeq;
      if (beforeEnc) record.enc = beforeEnc;
      if (beforeOverride) record.spaceOverride = beforeOverride;
      persistSoon(id);
      throw err;
    }
    if (!isMyTab(id)) dropBody(record);
    emit("change");
    return true;
  }

  /**
   * Re-encrypt legacy pre-§27 plain in-app notes (purging old server plaintext
   * history) and synced `.age` files whose `record.enc` was cleared by an
   * external plain write (without purging server history). Plain synced `.md`
   * files are skipped: they stay plain on disk and encrypt on the fly on push.
   * Each window does its own tabs; only the sync leader handles closed notes.
   * @param {{mineOnly?: boolean}} [opts]
   */
  async function sealSynced(opts = {}) {
    const mine = new Set(workspaces.current().tabs);
    const open = workspaces.openSet();
    const leader = !opts.mineOnly && isSyncLeader();
    let changed = false;
    for (const record of [...buffers.values()]) {
      if (!isDocument(record) || !record.sync || record.enc || record.trashedAt || record.sync.tombstone) continue;
      // Plain synced files stay plain UTF-8 on disk and encrypt on the fly in
      // pushPayload(); never overwrite them with age ciphertext or detach them.
      if (record.file && !wantsEncryptedDisk(record)) continue;
      const id = record.id;
      if (open.has(id) ? !mine.has(id) : !leader) continue;
      const space = record.sync.space;
      if (!space || !spaces.recipients(space).length) continue;
      if (!keyring.isUnlocked) continue;
      const wasDirty = record.sync.dirty;
      try {
        await sealForSpace(record, space);
      } catch (err) {
        console.log("[vrtti] upgrade: note not encrypted yet", id, err);
        continue;
      }
      // Only legacy pre-§27 plain in-app notes had plaintext history on the
      // server to purge. Synced `.age` files overwritten externally already
      // hold only ciphertext on the server.
      if (!record.file) {
        record.sync.purge = true;
        if (!wasDirty) record.sync.rewrap = true;
      }
      await persist({ ...record });
      if (!isMyTab(id)) dropBody(record);
      changed = true;
    }
    if (changed) emit("change");
    if (!opts.mineOnly) post("seal-synced", {});
  }
  on("seal-synced", () => void sealSynced({ mineOnly: true }));

  /**
   * The text and the title of a note for "Back up to a folder" (§27). The
   * text this device holds wins over the server copy: it may hold edits the
   * server has not got yet. null for a note this device cannot read.
   * @param {Change | {docId: string}} change The newest server row of the
   *   note, or only its id for a note the server has not got yet.
   * @returns {Promise<{text: string, title: string} | null>}
   */
  async function readForBackup(change) {
    const record = buffers.get(change.docId);
    if (record && !record.trashedAt) {
      try {
        const title = record.kind === "file" && !record.title ? backupName(titleOf(record)) : titleOf(record);
        return { text: await textOf(record.id), title, files: record.files, record };
      } catch {
        // A file not readable here: the server copy below.
      }
    }
    if (!("content" in change) || typeof change.content !== "string") return null;
    const meta = change.meta || {};
    try {
      const text = meta.enc ? await codec.decode(change.content ?? "", meta.enc, keyring) : change.content ?? "";
      const sealed = await unseal(meta.sealed);
      return {
        text,
        title: sealed?.title || sealed?.line || firstLineTitle(text),
        files: sanitizeAttachments(sealed?.files),
      };
    } catch {
      return null;
    }
  }

  /**
   * A file's name without `.age` and a text extension: the backup adds its
   * own (`.md` or `.md.age`), and `notes.md.age` must not become
   * `notes.md.age.md`.
   * @param {string} name
   */
  function backupName(name) {
    return name.replace(/\.age$/i, "").replace(/\.(md|markdown|txt)$/i, "") || name;
  }

  /**
   * The synced notes of a space that this device holds, by id: the backup
   * adds the ones the server has not got yet (§27).
   * @param {string} space @returns {string[]}
   */
  function idsInSpace(space) {
    return [...buffers.values()]
      .filter((r) => r.sync && !r.sync.tombstone && !r.trashedAt && !isSystemRecord(r) && spaceOf(r) === space)
      .map((r) => r.id);
  }

  /** A backup file as armored age for this device and the recovery key. @param {string} text */
  function encryptForBackup(text) {
    return codec.encode(text, codec.newEncMeta("this-device"), keyring);
  }

  /**
   * The PIN-locked notes close (ui/pin.js): the editor drops their states,
   * as for a lock of the keys, and shows the pad on the next open.
   */
  function pinLock() {
    setPinOpen(false);
    const ids = [...buffers.values()].filter((b) => b.pin).map((b) => b.id);
    emit("lock", { ids });
    emit("change");
  }

  /** The right PIN: every PIN-locked note opens in this window. */
  function pinUnlock() {
    setPinOpen(true);
    emit("unlock");
    emit("change");
  }

  /**
   * "Lock with PIN" and "Remove PIN lock" (architecture.md §27). The mark
   * travels sealed with a synced note; the PIN itself never leaves the
   * device (ui/pin.js).
   * @param {string} id @param {boolean} on
   */
  async function setPin(id, on) {
    const record = buffers.get(id);
    if (!record || Boolean(record.pin) === on) return false;
    if (on) record.pin = true;
    else delete record.pin;
    markDirty(record);
    await persist({ ...record });
    // The editor drops the note's state, undo history included, and shows
    // the pad: "Lock with PIN" takes the text off the screen at once.
    if (isPinLocked(record)) emit("lock", { ids: [id] });
    emit("change");
    return true;
  }

  /**
   * A scratch buffer built from text the user did not type: the history
   * dialog's "open as copy" (architecture.md §13.6).
   *
   * Deliberately without `sync`, like a conflict copy: an old revision opened
   * as a copy must never push itself back over the current one.
   *
   * @param {{content: string, title?: string, lang?: string,
   *          langSource?: 'auto' | 'user',
   *          enc?: import("../storage/idb.js").EncMeta}} fields
   */
  async function createFrom(fields) {
    const record = newBufferRecord();
    record.content = fields.content;
    if (fields.title) record.title = fields.title;
    if (fields.lang) record.lang = fields.lang;
    if (fields.langSource) record.langSource = fields.langSource;
    if (fields.enc) record.enc = fields.enc;
    buffers.set(record.id, record);
    await persist({ ...record });
    await workspaces.addTab(record.id);
    activate(record.id);
    emit("change");
    return record;
  }

  // Compare disk against this window's loaded file tabs: the file's own
  // stamp against `file.mtime`, the stamp of this device's last read or write
  // (§23). No hashing. FileSystemObserver replaces this poll when it is
  // stable.
  /**
   * Handle a `NotFoundError` on a `spaceManaged` file (open or closed).
   * Re-reads IndexedDB first to rule out a cross-window rename or unlink,
   * confirms the space folder itself is still reachable (unmounted-drive guard),
   * and re-stats the latest handle once. Only when the file is genuinely gone
   * inside a reachable space folder does this move the note into 30-day Trash
   * across the space.
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async function handleExternalSpaceFileDelete(id) {
    return runFileOp(id, async () => {
      // 1. Re-read IndexedDB once so a cross-window rename, unlink, or trash
      // never looks like an external deletion.
      const latest = await getBuffer(id).catch(() => undefined);
      if (
        !latest ||
        !isDocument(latest) ||
        !latest.file?.spaceManaged ||
        latest.file.unwritten ||
        !latest.sync ||
        latest.trashedAt ||
        latest.sync.tombstone
      ) {
        return false;
      }
      const space = spaceOf(latest);
      if (spaces.modeOf(space) === undefined) return false;
      if (storageOf(space).mode === "app") return false;

      // 2. Unmounted-drive guard: if the space folder itself is unreachable,
      // never auto-trash any notes.
      const dir = await spaceDirHandle(space);
      if (!dir || !(await isDirectoryReachable(dir))) return false;

      // 3. Re-read the handle from IndexedDB and re-stat once to confirm the
      // file is genuinely gone (not renamed by a sibling window right before).
      const storedHandle = await getHandle(latest.file.handleId).catch(() => undefined);
      const latestHandle = storedHandle?.handle ?? handles.get(latest.file.handleId);
      if (!latestHandle) return false;
      handles.set(latest.file.handleId, latestHandle);
      try {
        await lastModified(latestHandle);
        return false;
      } catch (err) {
        if (!isNotFoundErr(err)) return false;
      }

      const record = buffers.get(id);
      if (
        !record ||
        !record.file?.spaceManaged ||
        record.file.unwritten ||
        record.trashedAt ||
        record.sync?.tombstone
      ) {
        return false;
      }
      if (saveTimers.has(id)) return false;

      // 4. Obtain the note body for 30-day Trash.
      materialize(id);
      /** @type {string | undefined} */
      let rawContent;
      /** @type {import("../storage/idb.js").EncMeta | undefined} */
      let fetchedEnc;
      /** @type {string | undefined} */
      let fetchedFirstLine;

      if (typeof record.content === "string") {
        rawContent = record.content;
      } else if (record.enc && plain.has(id)) {
        rawContent = plain.get(id);
      } else if (record.sync && record.sync.rev > 0) {
        // Closed file with no in-memory text: fetch the last server revision
        // BEFORE queuing `deleted` so 30-day Trash keeps the body. Keep
        // `record.sync.rev` unchanged so an unseen newer server edit returns
        // HTTP 409 and revives the note.
        if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
        if (!spaces.fetchDoc) return false;
        let fetched;
        try {
          fetched = await spaces.fetchDoc(id);
        } catch (err) {
          if (err && /** @type {any} */ (err).status === 404) {
            await forget(id);
            await closeHere(id);
            return true;
          }
          console.log("[vrtti] external delete deferred (fetchDoc failed):", id, err);
          return false;
        }
        if (!fetched || fetched.kind !== "text" || typeof fetched.content !== "string") {
          await forget(id);
          await closeHere(id);
          return true;
        }
        rawContent = fetched.content;
        fetchedEnc = fetched.meta?.enc;
        const sealedMeta = await unseal(fetched.meta?.sealed);
        if (sealedMeta?.line !== undefined) fetchedFirstLine = sealedMeta.line;
      } else {
        // Unpushed (rev === 0) closed note with no in-memory text: forget cleanly.
        await forget(id);
        await closeHere(id);
        return true;
      }

      const sealed = await sealTrashBody(
        record,
        rawContent ?? "",
        space,
        fetchedEnc,
        fetchedFirstLine
      );

      const oldHandleId = record.file.handleId;
      // Preserve any sibling `<stem>/` attachments in IndexedDB before moving
      // this externally deleted space note into 30-day Trash and cleaning `<stem>/`.
      if (record.files?.length) {
        const oldStem = stemOfSpaceFile(record.file.name);
        if (oldStem) {
          await sealSpaceAttachmentsToIdb(dir, oldStem, record.files, {
            encrypted: wantsEncryptedDisk(record),
            onServer: Boolean(record.sync && record.sync.rev > 0),
          }).catch((err) =>
            console.log("[vrtti] external delete: sealing space attachments failed:", id, err)
          );
          await removeEntry(dir, oldStem, { recursive: true, ignoreMissing: true }).catch(() => {});
        }
        for (const entry of record.files) delete entry.diskName;
      }
      /** @type {NonNullable<BufferRecord["trashedFile"]>} */
      const trashedFile = {
        kind: "space",
        name: record.file.name,
        form: wantsEncryptedDisk(record) ? "enc" : "plain",
      };

      await deleteHandleRecord(oldHandleId);

      const now = Date.now();
      record.trashedFile = trashedFile;
      delete record.file;
      record.kind = "scratch";
      diskFailed.delete(id);
      record.content = sealed.content;
      if (sealed.enc) record.enc = sealed.enc;
      else delete record.enc;
      if (sealed.firstLine !== undefined) record.firstLine = sealed.firstLine;
      delete record.pendingPull;
      record.trashedAt = now;
      delete record.closedAt;
      record.originSpace = space;
      record.updatedAt = now;
      liveDocs.delete(id);
      liveFirstLines.delete(record);
      plain.delete(id);

      if (record.sync && record.sync.rev > 0) {
        const priorDirty = Boolean(record.sync.dirty && !record.sync.rewrap);
        // Keep `record.sync.rev` unchanged (never advance to fetched.rev) so an
        // unseen newer server edit returns 409 and revives the note.
        record.sync = {
          ...record.sync,
          rev: record.sync.rev,
          dirty: true,
          space,
          tombstone: "deleted",
          priorDirty,
        };
        delete record.sync.spaceSeq;
      } else {
        delete record.sync;
      }

      await persist({ ...record });
      await closeHere(id);
      spaces.syncNow?.();
      return true;
    });
  }

  let watching = false;
  async function checkExternalChanges() {
    // Alt-tabbing fires focus again while a pass is still awaiting disk IO.
    // Two overlapping passes would see the same change and fork it twice.
    if (watching) return;
    watching = true;
    try {
      await comparePass();
      if (isSyncLeader()) await stampRecentFiles();
    } finally {
      watching = false;
    }
  }

  async function comparePass() {
    /** @type {Map<string, boolean>} */
    const reachable = new Map();
    /** @param {string} space */
    const isSpaceDirReachable = async (space) => {
      if (!reachable.has(space)) {
        const dir = await spaceDirHandle(space);
        reachable.set(space, Boolean(dir && (await isDirectoryReachable(dir))));
      }
      return Boolean(reachable.get(space));
    };

    for (const record of openBuffers()) {
      if (
        !record.file &&
        needsSpaceFolderCreation(record) &&
        !saveTimers.has(record.id) &&
        !isEmpty(record) &&
        keyring.isUnlocked &&
        !(record.enc && undecodable.get(record.id) === record.content)
      ) {
        // An open folder-space note deferred to IndexedDB while the drive was
        // unmounted: materialize its disk file once the folder is reachable.
        const space = spaceOf(record);
        if (await isSpaceDirReachable(space)) {
          await runFileOp(record.id, async () => {
            const current = buffers.get(record.id);
            if (
              !current ||
              current.file ||
              !needsSpaceFolderCreation(current) ||
              saveTimers.has(current.id) ||
              isEmpty(current) ||
              !keyring.isUnlocked
            ) {
              return;
            }
            materialize(current.id);
            if (current.sync && current.sync.rev > 0) {
              const overrideForm = current.spaceOverride?.form;
              await placeInSpace(current, {
                space,
                targetForm: overrideForm,
                keepFormOverride: Boolean(overrideForm),
              });
            } else {
              await createSpaceFolderFile(current, {
                includeSlug: line1Exited.has(current.id) || Boolean(current.title),
              });
            }
          }).catch((err) => {
            if (err instanceof codec.LockedError && record.enc && typeof record.content === "string") {
              undecodable.set(record.id, record.content);
            }
          });
        }
        continue;
      }
      const handle = handleFor(record);
      if (!handle || !record.file) continue;
      if (largeHooks?.has(record.id)) {
        // Large-file sessions keep the body in Rust/Worker: compare mtime only
        // so focus/interval polling never pulls 55 MB onto the JS main thread.
        try {
          const stat = await lastModified(handle);
          if (record.file.mtime !== undefined && stat !== record.file.mtime) {
            if (!largeHooks.isDirty(record.id)) {
              record.file.mtime = stat;
              await persist({ ...record });
              largeHooks.reload(record.id);
            } else {
              largeHooks.markConflict(record.id);
            }
          }
        } catch (err) {
          await refreshPermissionFlag(record, err);
        }
        continue;
      }
      if (typeof record.content !== "string") {
        // A tab never read has no working copy to compare: its next activation
        // reads the file as it is. The active tab may be showing "File not
        // available", so a file that came back is read here (§23). For open
        // `spaceManaged` tabs (active or inactive), also check for external
        // deletion inside a reachable space folder.
        if (record.id === activeId) {
          try {
            // Capture mtime before bodyOf() updates it via takeDisk(), so an
            // external edit while unread still marks the synced note dirty.
            const prevMtime = record.file.mtime;
            const read = await bodyOf(record.id);
            if (record.sync && prevMtime !== undefined && read.mtime !== prevMtime) {
              markDirty(record);
              await persist({ ...record });
              emit("change");
            }
            emit("available", { id: record.id });
          } catch (err) {
            if (isNotFoundErr(err) && record.file.spaceManaged && !record.file.unwritten) {
              await handleExternalSpaceFileDelete(record.id);
            }
          }
        } else if ((record.file.spaceManaged || record.sync) && !record.file.unwritten) {
          try {
            const stat = await lastModified(handle);
            if (record.sync && stat !== record.file.mtime) {
              if (record.file.mtime !== undefined) markDirty(record);
              record.file.mtime = stat;
              await persist({ ...record });
            }
          } catch (err) {
            if (isNotFoundErr(err) && record.file.spaceManaged) {
              const deleted = await handleExternalSpaceFileDelete(record.id);
              if (!deleted) await refreshPermissionFlag(record, err);
            }
          }
        }
        continue;
      }
      // A persist is pending: its own pre-write check sees whatever is on
      // disk, with the keystroke rule, which is the right one for a tab
      // with unsaved text.
      if (saveTimers.has(record.id)) continue;
      try {
        if (record.file.unwritten) {
          // The retry of a failed write (§23), on focus and on the interval.
          await writeBody(record);
          await persist({ ...record });
          continue;
        }
        const disk = await movedOnDisk(record, handle);
        if (!disk) continue;
        // Two encryptions of the same text give different bytes, so this
        // shortcut simply never fires for a `.age` file. Correct, only slower:
        // a touched `.age` file takes the replace path instead.
        if (disk.content === record.content) {
          // Same bytes: a touch. Keep the new stamp, so this file stops
          // re-triggering on every poll.
          record.file.mtime = disk.mtime;
          await persist({ ...record });
          continue;
        }
        // Clean here (no persist pending, nothing unwritten): a silent
        // reload, no fork (§2).
        await replaceFromDisk(record.id, disk);
      } catch (err) {
        if (isNotFoundErr(err) && record.file?.spaceManaged && !record.file.unwritten) {
          const deleted = await handleExternalSpaceFileDelete(record.id);
          if (deleted) continue;
        }
        // Unreadable: permission dropped, or the file is gone. A poll must
        // never throw, and only the first case earns a reconnect marker.
        await refreshPermissionFlag(record, err);
      }
    }
  }

  /**
   * Does this buffer's file need a click: a permission grant, a re-pick, or
   * the retry of a write that failed (§23)?
   * @param {BufferRecord} record
   */
  function needsReconnect(record) {
    return Boolean(
      record.file && (needsPermission.has(record.file.handleId) || record.file.unwritten)
    );
  }

  /**
   * Runs from a click, which is the only context where requestPermission may
   * prompt. Reconnect never overwrites (§23): after a grant or a fresh pick
   * the file is the body and the record reads it. Only an `unwritten` record
   * writes its held text, through the pre-write check.
   * @param {string} id
   */
  async function reconnect(id) {
    const record = buffers.get(id);
    const handle = handleFor(record);
    if (!record || !record.file || !handle) return false;
    const handleId = record.file.handleId;
    if (isDesktop) {
      // A native write that failed for another reason than a missing file
      // (a full disk, a lock) needs a retry, not a picker: the file is there.
      if (record.file.unwritten && isNativeHandle(handle)) {
        const missing = await lastModified(handle).then(
          () => false,
          (err) => Boolean(err && err.name === "NotFoundError")
        );
        if (!missing) {
          const ok = await writeBody(record);
          await persist({ ...record });
          if (ok) emit("available", { id });
          return ok;
        }
      }
      // In the shell a reconnect is otherwise a fresh pick. Either the record
      // is from before the native backend and holds a WebView2 handle, which
      // cannot tell Rust which file it points at, or it is a native root whose
      // file moved or vanished (architecture.md §17, "Mixed handles"). The
      // picker runs from this click because a click is the only place a
      // picker may open. Same handle id, so the buffer keeps its link.
      let picked;
      try {
        picked = await pickFile();
      } catch (err) {
        if (err && /** @type {any} */ (err).name === "AbortError") return false;
        throw err;
      }
      handles.set(handleId, picked);
      const stored = await getHandle(handleId);
      await putHandle({
        id: handleId,
        kind: "file",
        handle: picked,
        name: picked.name,
        addedAt: stored ? stored.addedAt : Date.now(),
      });
      post("file-handle", { kind: "put", id: handleId });
      record.file.name = picked.name;
      needsPermission.delete(handleId);
      // The old file's stamp says nothing about the picked one.
      delete record.file.mtime;
      if (record.file.unwritten) {
        await writeBody(record);
        await persist({ ...record });
      } else if (typeof record.content === "string") {
        // The picked file is the body: never overwrite it with the tab.
        await replaceFromDisk(id);
      } else {
        // Nothing loaded: the next read takes the picked file. It may hold
        // other text than the lost one, so the server hears about it.
        markDirty(record);
        await persist({ ...record });
      }
    } else {
      if (!(await ensurePermission(handle, "readwrite"))) return false;
      needsPermission.delete(handleId);
      if (record.file.unwritten) {
        await writeBody(record);
        await persist({ ...record });
      } else if (typeof record.content === "string") {
        await checkExternalChanges();
      }
    }
    // The editor re-reads a tab that showed "File not available".
    emit("available", { id });
    emit("change");
    return true;
  }

  /**
   * Unlink file (§23): the inverse of Save to disk. The body becomes the
   * record's own `content`, the record a scratch one, and the handle row
   * goes. The file on disk is not touched. Also the way out of a lost file,
   * as long as its text is held (`unwritten`); a file that cannot be read
   * rejects with UnavailableError, and the command says so.
   * @param {string} id @returns {Promise<BufferRecord | null>}
   */
  async function unlinkFile(id) {
    const record = buffers.get(id);
    if (!record || !record.file) return null;
    const pending = saveTimers.has(id);
    dropTimers(id);
    if (pending) await persistNow(id);
    materialize(id);
    const raw = await body(id);
    const { handleId, name, spaceManaged } = record.file;
    const wasEnc = Boolean(record.enc);

    // Seal `<stem>/` attachments back into IndexedDB before dropping the space
    // folder link so the unlinked in-app note stays readable offline. Leave
    // `<stem>/` beside the untouched `.md` file on disk ("file stays on disk").
    if (spaceManaged && record.files?.length && record.sync) {
      const oldDir = await spaceDirHandle(spaceOf(record));
      const oldStem = stemOfSpaceFile(name);
      if (oldDir && oldStem) {
        await sealSpaceAttachmentsToIdb(oldDir, oldStem, record.files, {
          encrypted: wasEnc,
          onServer: Boolean(record.sync.rev > 0),
        }).catch((err) => console.log("[vrtti] unlink: sealing space attachments failed:", id, err));
      }
      for (const entry of record.files) delete entry.diskName;
    }

    // Notes stored in the app always remain encrypted at rest in IndexedDB:
    // encrypt a plain synced file before dropping its file link.
    if (record.sync && !record.enc) {
      if (!keyring.isUnlocked) throw new Error("unlink: the keyring is locked");
      const probe = { ...record, enc: codec.newEncMeta("space") };
      const ciphertext = await encodeFor(probe, raw);
      record.enc = probe.enc;
      record.firstLine = probe.firstLine;
      record.content = ciphertext;
      if (isMyTab(id)) plain.set(id, raw);
      delete record.sync.spaceSeq;
    } else {
      record.content = raw;
    }

    handles.delete(handleId);
    needsPermission.delete(handleId);
    await deleteHandle(handleId);
    post("file-handle", { kind: "delete", id: handleId });
    // Keep a custom file's name as its label; never copy a timestamped
    // spaceManaged filename into `record.title`.
    if (!record.title && !spaceManaged) {
      record.title = decryptedName(name);
      // The title is metadata that syncs (§5); a scratch doc has no file
      // name to show on the other devices.
      markDirty(record);
    }
    record.kind = "scratch";
    delete record.file;
    if (record.sync) {
      if (storageOf(spaceOf(record)).mode !== "app") {
        record.spaceOverride = { place: "app" };
      } else {
        delete record.spaceOverride;
      }
    }
    diskFailed.delete(id);
    await persist({ ...record });
    if (!isMyTab(id)) plain.delete(id);
    emit("change");
    return record;
  }

  /**
   * The sync leader's watch over closed synced files (§23): one stat per closed
   * file-backed note on focus, the 30-second interval, and before each push
   * round. Checks `isDirectoryReachable(spaceDir)` once per folder-backed space
   * first and skips the entire space when unreachable (unmounted drive). A
   * changed stamp marks the note dirty; a `NotFoundError` on a `spaceManaged`
   * file inside a reachable space folder routes to external deletion.
   */
  let stamping = false;
  async function stampRecentFiles() {
    if (stamping) return;
    stamping = true;
    try {
      /** @type {Map<string, boolean>} */
      const reachable = new Map();
      /** @param {string} space */
      const isSpaceDirReachable = async (space) => {
        if (!reachable.has(space)) {
          const dir = await spaceDirHandle(space);
          reachable.set(space, Boolean(dir && (await isDirectoryReachable(dir))));
        }
        return Boolean(reachable.get(space));
      };

      for (const record of [...buffers.values()]) {
        if (!record.sync || isSystemRecord(record) || record.sync.tombstone || record.trashedAt) {
          continue;
        }
        if (workspaces.ownerOf(record.id) !== null) continue;
        if (!record.file) {
          // Closed folder-space note deferred to IndexedDB while the drive was
          // unmounted: materialize its disk file once the folder returns.
          if (
            !record.spaceOverride?.place &&
            !isEmpty(record) &&
            keyring.isUnlocked &&
            !(record.enc && undecodable.get(record.id) === record.content)
          ) {
            const space = spaceOf(record);
            if (storageOf(space).mode !== "app" && (await isSpaceDirReachable(space))) {
              const overrideForm = record.spaceOverride?.form;
              try {
                await placeInSpace(record, {
                  space,
                  targetForm: overrideForm,
                  keepFormOverride: Boolean(overrideForm),
                });
              } catch (err) {
                if (
                  err instanceof codec.LockedError &&
                  record.enc &&
                  typeof record.content === "string"
                ) {
                  undecodable.set(record.id, record.content);
                }
              }
            }
          }
          continue;
        }
        if (record.file.spaceManaged) {
          const space = spaceOf(record);
          if (storageOf(space).mode !== "app" && !(await isSpaceDirReachable(space))) {
            // Unmounted/unreachable space folder: skip every file in this space
            // without statting or auto-trashing.
            continue;
          }
        }
        if (record.file.unwritten && typeof record.content === "string") {
          // Retry writing held content once the folder is reachable again.
          await writeBody(record);
          await persist({ ...record });
          if (!isMyTab(record.id)) dropBody(record);
          continue;
        }
        const handle = handleFor(record);
        if (!handle) continue;
        let stat;
        try {
          stat = await lastModified(handle);
        } catch (err) {
          if (isNotFoundErr(err) && record.file.spaceManaged && !record.file.unwritten) {
            await handleExternalSpaceFileDelete(record.id);
          }
          continue;
        }
        if (stat === record.file.mtime) continue;
        // Unknown means "never read since the migration": nothing to compare,
        // so no edit to report, only a stamp to keep.
        if (record.file.mtime !== undefined) markDirty(record);
        record.file.mtime = stat;
        await persist({ ...record });
      }
    } finally {
      stamping = false;
    }
  }

  /**
   * An empty scratch buffer never reaches Recent (user decision, 2026-09-24):
   * a Recent full of "untitled" rows with nothing in them is noise. Empty
   * means no text, no name of its own, not on disk and readable: a locked
   * doc's content is ciphertext, and a blank file is still a file.
   * @param {BufferRecord} record
   */
  function isEmpty(record) {
    if (!isDocument(record) || record.kind === "file" || record.title || record.files?.length) return false;
    materialize(record.id);
    if (record.enc) {
      // A synced note is encrypted even while empty (§27), so its decoded
      // text decides. Without it in memory (after a restart) the first line
      // does: "" means no line with anything on it. Any other preset is a
      // note the user encrypted on purpose, and that is never empty.
      if (record.enc.preset !== "space") return false;
      const text = plain.get(record.id) ?? (record.firstLine === "" ? "" : undefined);
      return text !== undefined && text.trim() === "";
    }
    return (record.content ?? "").trim() === "";
  }

  /**
   * Drop a record for good. One the server holds (pushed at least once) goes
   * as a `deleted` tombstone, so the other devices drop their copy too
   * (architecture.md §3); afterPush turns the landed push into the removal,
   * and closedBuffers() hides the record until then. Anything else is
   * removed on the spot. Callers take the record out of the tabs themselves.
   * @param {BufferRecord} record
   */
  async function discard(record) {
    if (record.sync && record.sync.rev > 0) {
      record.sync.tombstone = "deleted";
      record.sync.dirty = true;
      record.updatedAt = Date.now();
      await persist({ ...record });
      emit("change");
      return;
    }
    await forget(record.id);
  }

  /** The record is gone: from memory, IndexedDB and the other windows. @param {string} id */
  async function forget(id) {
    const record = buffers.get(id);
    buffers.delete(id);
    liveDocs.delete(id);
    if (record) liveFirstLines.delete(record);
    plain.delete(id);
    clearLocalArchiveAttachments(id);
    await remove(id);
    // Nothing else owns a file record's or trashed custom file's handle row;
    // left behind, it would sit in the store forever.
    if (record?.file) await deleteHandleRecord(record.file.handleId);
    if (record?.trashedFile?.handleId) await deleteHandleRecord(record.trashedFile.handleId);
    if (record?.files?.length) void pruneOrphanBlobs(buffers.values()).catch(() => {});
    emit("change");
  }

  /**
   * Append prepared attachments to a note, materializing its desktop space
   * folder `<stem>.md` + `<stem>/` when needed and marking the note dirty.
   * @param {string} id
   * @param {import("../storage/idb.js").AttachmentMeta[]} entries
   */
  async function addAttachments(id, entries) {
    const record = buffers.get(id);
    if (!record || !isDocument(record) || !entries.length) return false;
    const next = [...(record.files ?? []), ...entries];
    record.files = next;
    record.updatedAt = Date.now();
    markDirty(record);
    if (needsSpaceFolderCreation(record)) {
      await writeStage(id);
    } else {
      if (record.file?.spaceManaged && record.sync?.space) {
        const dir = await spaceDirHandle(spaceOf(record));
        if (dir) {
          await syncSpaceAttachmentsDir(dir, stemOfSpaceFile(record.file.name), record.files, {
            encrypted: wantsEncryptedDisk(record),
          }).catch((err) => console.log("[vrtti] space attachment write failed:", id, err));
        }
      }
      await persist({ ...record });
    }
    emit("files", { id });
    emit("change");
    return true;
  }

  /**
   * Remove one attachment from a note by id. Returns `{ entry, index }` so the
   * caller can offer an Undo toast. Keeps the blob in IndexedDB until the Undo
   * window ends so Undo restores cleanly on both phone and desktop space folders.
   * @param {string} id @param {string} fileId
   * @returns {Promise<{ entry: import("../storage/idb.js").AttachmentMeta, index: number } | null>}
   */
  async function removeAttachment(id, fileId) {
    const record = buffers.get(id);
    if (!record || !Array.isArray(record.files)) return null;
    const index = record.files.findIndex((f) => f.id === fileId);
    if (index < 0) return null;
    const [entry] = record.files.splice(index, 1);
    if (record.file?.spaceManaged && record.sync?.space) {
      const dir = await spaceDirHandle(spaceOf(record));
      if (dir) {
        const stem = stemOfSpaceFile(record.file.name);
        // Seal the removed attachment into IDB before deleting from disk so Undo works.
        await sealSpaceAttachmentsToIdb(dir, stem, [entry], {
          encrypted: wantsEncryptedDisk(record),
          onServer: Boolean(record.sync && record.sync.rev > 0),
        }).catch(() => {});
        await syncSpaceAttachmentsDir(dir, stem, record.files, {
          encrypted: wantsEncryptedDisk(record),
        }).catch((err) => console.log("[vrtti] removing space attachment failed:", id, err));
      }
    }
    if (record.files.length === 0) delete record.files;
    record.updatedAt = Date.now();
    markDirty(record);
    await persist({ ...record });
    emit("files", { id });
    emit("change");
    return { entry, index };
  }

  /**
   * Undo a removal by re-inserting the attachment at its previous index.
   * @param {string} id
   * @param {import("../storage/idb.js").AttachmentMeta} entry
   * @param {number} index
   */
  async function restoreAttachment(id, entry, index) {
    const record = buffers.get(id);
    if (!record || !isDocument(record)) return false;
    const list = record.files ? [...record.files] : [];
    if (list.some((f) => f.id === entry.id)) return true;
    list.splice(Math.max(0, Math.min(index, list.length)), 0, entry);
    record.files = list;
    record.updatedAt = Date.now();
    markDirty(record);
    if (record.file?.spaceManaged && record.sync?.space) {
      const dir = await spaceDirHandle(spaceOf(record));
      if (dir) {
        await syncSpaceAttachmentsDir(dir, stemOfSpaceFile(record.file.name), record.files, {
          encrypted: wantsEncryptedDisk(record),
        }).catch(() => {});
      }
    }
    await persist({ ...record });
    emit("files", { id });
    emit("change");
    return true;
  }

  /** Run local IndexedDB orphan blob cleanup against all live + trashed records. */
  function pruneBlobs() {
    return pruneOrphanBlobs(buffers.values());
  }

  /**
   * Discard the empty documents among these ids that are open nowhere. Runs
   * once at start over everything closed (the rows that piled up before the
   * rule existed, and the tabs of windows quit mid-way), and over a dissolved
   * workspace's tabs, which is how a folder window's untouched first buffer
   * would otherwise land in Recent. Only ids handed in are looked at: a sweep
   * over every closed record on each workspace change could hit a buffer
   * another window has persisted but not tabbed yet.
   * @param {string[]} ids
   */
  async function discardEmpty(ids) {
    const open = workspaces.openSet();
    /** @type {string[]} */
    const deletes = [];
    for (const id of ids) {
      const record = buffers.get(id);
      if (!record || open.has(id) || record.sync?.tombstone === "deleted") continue;
      if (!isEmpty(record)) continue;
      if ((record.sync && record.sync.rev > 0) || record.file) {
        await discard(record);
      } else {
        buffers.delete(id);
        liveDocs.delete(id);
        liveFirstLines.delete(record);
        plain.delete(id);
        deletes.push(id);
      }
    }
    if (deletes.length > 0) {
      await putBuffersBatch({ deletes });
      for (const id of deletes) post("buffer-deleted", { id });
      emit("change");
    }
    void pruneOrphanBlobs(buffers.values()).catch(() => {});
  }

  // The point of the whole app: closing never asks anything. Close means
  // "leave this workspace": the buffer goes to Recent, and the tab beside it
  // takes the screen (architecture.md §14). An empty buffer goes nowhere.
  /** @param {string} id */
  async function close(id) {
    const record = buffers.get(id);
    const index = workspaces.current().tabs.indexOf(id);
    if (!record || index < 0) return;
    const visibleBefore = openBuffers().filter(isTabVisible);
    const visIndex = visibleBefore.findIndex((b) => b.id === id);
    // Flush any dirty large-file edits BEFORE `evict` closes and frees the session.
    if (largeHooks?.has(id) && largeHooks.isDirty(id)) {
      await largeHooks.save(id).catch(() => {});
    }
    // Materialize any live Text rope before `evict` drops the cached EditorState.
    materialize(id);
    emit("evict", { id });
    // The flush: a keystroke still in its debounce reaches its storage now,
    // because the working copy goes next (§23).
    const pending = saveTimers.has(id);
    dropTimers(id);
    if (pending) await persistNow(id);
    // Run any pending one-time first-line rename (persisting and broadcasting
    // "file-handle") BEFORE removing the tab so sibling windows and the closed
    // file poll never stat the old timestamp-only path.
    await runFileOp(id, async () => {
      if (record.file?.spaceManaged && record.file.needsFirstLineRename) {
        await maybeRenameFromFirstLine(id).catch((err) =>
          console.log("[vrtti] close first-line rename skipped:", id, err)
        );
      }
    });
    line1Exited.delete(id);
    // In Recent, a file-backed record has no body in memory (§23).
    dropBody(record);
    const empty = isEmpty(record);
    if (empty) {
      await discard(record);
    } else {
      record.closedAt = Date.now();
      await persist({ ...record });
    }
    await workspaces.removeTab(id);

    if (id === activeId) {
      // Null first: the next activate() must see no previousId, or the editor
      // would park its live state back into the buffer we just evicted.
      activeId = null;
      const next = nextOpenTab(index, visIndex);
      if (next) activate(next.id);
      else await create();
    }
    emit("change");
  }

  /**
   * Bring a buffer into this workspace. Three cases: already a tab here
   * (activate), a tab in another window (that window should come forward,
   * unit 14.2), or closed (take it).
   * @param {string} id
   */
  async function reopen(id) {
    const record = buffers.get(id);
    if (!record) return;
    const owner = workspaces.ownerOf(id);
    if (owner === workspaces.id) return activate(id);
    if (owner !== null) {
      // Open in another window: that window comes forward, this one stays.
      post("focus", { ws: owner });
      return;
    }
    delete record.closedAt;
    record.updatedAt = Date.now();
    await persist({ ...record });
    await workspaces.addTab(id);
    activate(id);
    emit("change");
  }

  /**
   * The sidebar drag (architecture.md §9): the Open list is this workspace's
   * tab order, so a move is a workspace write and a redraw, nothing on the
   * buffer record. `beforeId` null means last.
   * @param {string} id @param {string | null} beforeId
   */
  async function moveTab(id, beforeId) {
    await workspaces.moveTab(id, beforeId);
    emit("change");
  }

  async function load() {
    for (const record of await getAllBuffers()) buffers.set(record.id, record);
    // Handles come back from IndexedDB with their permission possibly back at
    // "prompt". Nothing prompts here: that needs a user gesture. Nothing is
    // read here either: a file body is read when its tab is shown (§23).
    // The store also holds directory handles for opened folders
    // (model/folders.js owns those). A directory handle here would be a file
    // handle that cannot read.
    const fileHandles = (await getAllHandles()).filter((stored) => stored.kind !== "directory");
    for (const stored of fileHandles) handles.set(stored.id, stored.handle);
    // Asked in parallel so multiple silent browser handles cost one
    // LIMITS.query in total instead of N * LIMITS.query, staying under the
    // 10 s start watch (architecture.md §30).
    await Promise.all(
      fileHandles.map(async (stored) => {
        if ((await permissionState(stored.handle)) !== "granted") {
          needsPermission.add(stored.id);
        }
      })
    );
  }

  // ---- Other windows (architecture.md §14.2) ------------------------------

  // A record written in another window. Two rules. A buffer in this window's
  // tabs has one writer, this window, so an incoming copy of it is an
  // external replace (until unit 14.3 routes the sync leader's applies to the
  // owner, this is how they land), and keystrokes still waiting in a debounce
  // here win over it. Any other record is simply the newer copy.
  on("buffer", ({ record }) => {
    void adoptFromWindow(record);
  });

  on("buffer-deleted", ({ id }) => {
    void evictFromWindow(id);
  });

  /** @param {BufferRecord} record */
  async function adoptFromWindow(record) {
    const id = record.id;
    if (isMyTab(id) && saveTimers.has(id)) return;
    if (/** @type {any} */ (record).bodyOmitted) {
      const stored = await getBuffer(id);
      if (!stored) return;
      record = stored;
    }
    const mine = isMyTab(id);
    if (mine && saveTimers.has(id)) return;
    // Lazy-load any file handle created or updated by a sibling window before
    // this window attempts a disk read, stat, or custom-file restore.
    const incomingHandleId = record.file?.handleId ?? record.trashedFile?.handleId;
    if (incomingHandleId && !handles.has(incomingHandleId)) {
      const stored = await getHandle(incomingHandleId).catch(() => undefined);
      if (stored?.handle) handles.set(stored.id, stored.handle);
    }
    const previous = buffers.get(id);
    // A file-backed record travels without its body (§23). Keep this window's
    // working copy only when both the file handle and disk encryption form
    // still match; otherwise a sibling conversion (In the app -> Folder plain
    // or Encrypt/Decrypt) would keep stale ciphertext in a plain record.
    const loaded =
      mine &&
      Boolean(record.file) &&
      previous?.file?.handleId === record.file?.handleId &&
      Boolean(previous?.enc) === Boolean(record.enc) &&
      typeof record.content !== "string" &&
      typeof previous?.content === "string";
    if (loaded) record.content = previous?.content;
    // The settings record is the one record that every window writes, so a
    // copy from another window can cross a write here. The entries merge;
    // a replace would take a switch back that the user just made (see
    // joinCopies in model/spellsettings.js). The result is not stored from
    // here: it is dirty where it has something new, and the window that
    // syncs stores it with the push.
    if (id === SETTINGS_ID && previous) record = joinCopies(previous, record);
    buffers.set(id, record);
    // A language switched in another window (or pulled by the sync leader)
    // changes no text, so nothing below would repaint the marks.
    if ((previous?.spellOff ?? []).join() !== (record.spellOff ?? []).join()) {
      emit("spell", { id });
    }
    if (isSystemRecord(record)) {
      plain.delete(id);
      emitSystem(record);
      emit("change");
      return;
    }
    // "Lock with PIN" in another window: the text leaves this screen too,
    // also when nothing else about the note changed.
    if (mine && isPinLocked(record) && !previous?.pin) emit("lock", { ids: [id] });
    // Trashed or removed in another window (user trash, leader lost space, or
    // external deletion in a space folder): the tab here closes cleanly.
    if ((record.trashedAt || record.sync?.forget) && mine) {
      plain.delete(id);
      await closeHere(id);
      return;
    }
    if (loaded) {
      // Only a file write elsewhere moves the stamp of this window's tab:
      // the sync leader applied a pull itself (§14.3 fallback). The file is
      // the body, so the tab reads it; the leader already told the server.
      if (record.file?.mtime !== previous?.file?.mtime) {
        // The old stamp until the read lands: a read that fails leaves the
        // tab's text as it was, and the next poll must still see the change.
        if (previous?.file) record.file = { ...record.file, mtime: previous.file.mtime };
        await replaceFromDisk(id, undefined, { edit: false }).catch((err) =>
          console.log("[vrtti] re-read after another window's write failed", id, err)
        );
      }
      emit("change");
      return;
    }
    const contentChanged =
      !previous ||
      previous.content !== record.content ||
      Boolean(previous.enc) !== Boolean(record.enc);
    // The decoded text belongs to the old ciphertext.
    if (contentChanged) {
      liveDocs.delete(id);
      if (previous) liveFirstLines.delete(previous);
      plain.delete(id);
    }
    if (mine && contentChanged) {
      if (typeof record.content === "string") {
        await announceReplace(record);
      } else if (record.file) {
        await replaceFromDisk(id, undefined, { edit: false }).catch((err) =>
          console.log("[vrtti] re-read after another window's storage change failed", id, err)
        );
      }
    }
    emit("change");
  }

  /** @param {string} id */
  async function evictFromWindow(id) {
    if (!buffers.has(id)) return;
    const prev = buffers.get(id);
    buffers.delete(id);
    liveDocs.delete(id);
    if (prev) liveFirstLines.delete(prev);
    plain.delete(id);
    emit("evict", { id });
    if (workspaces.current().tabs.includes(id)) await workspaces.removeTab(id);
    if (id === activeId) {
      activeId = null;
      const next = openBuffers()[0];
      if (next) activate(next.id);
      else await create();
    }
    emit("change");
  }

  // A workspace change this store did not ask for: another window wrote a
  // record, a workspace dissolved into Recent, a double take was lost. The
  // active buffer has to stay inside the tabs, and the UI has to redraw. Own
  // tab writes are skipped: close() moves the active buffer to the neighbour
  // itself, and this would pre-empt it with the first tab.
  workspaces.events.addEventListener("change", (event) => {
    if (!(/** @type {CustomEvent} */ (event).detail?.foreign)) return;
    // This window is being closed and its workspace is gone: creating a
    // buffer now would write the workspace back (see workspace.js).
    if (workspaces.isDissolved) return;
    const tabs = workspaces.current().tabs;
    // A tab another window took (a dissolve, a lost double take) keeps no
    // body here any more (§23); its owner reads its own.
    for (const record of buffers.values()) {
      if (!tabs.includes(record.id) && !saveTimers.has(record.id)) dropBody(record);
    }
    if (activeId && !tabs.includes(activeId)) {
      activeId = null;
      const next = openBuffers()[0];
      if (next) activate(next.id);
      else void create();
    }
    emit("change");
  });

  // A workspace this window dissolved (its window is gone): discard empty tabs
  // and stamp closedAt on local tabs (§14, §28).
  workspaces.events.addEventListener("dissolved", (event) => {
    const tabs = /** @type {CustomEvent} */ (event).detail?.tabs ?? [];
    void finishDissolve(tabs);
  });

  /** @param {string[]} tabs */
  async function finishDissolve(tabs) {
    await discardEmpty(tabs);
    const open = workspaces.openSet();
    for (const id of tabs) {
      const record = buffers.get(id);
      if (!record || open.has(id) || record.trashedAt) continue;
      if (!record.sync && !record.closedAt) {
        record.closedAt = Date.now();
        await persist({ ...record });
      }
    }
  }

  // Separate from load(): UI modules mount between the two, so they are
  // subscribed before the first "active" event fires.
  async function start() {
    // Stamp closedAt on pre-§28 closed local notes before checking expiry so
    // upgrading never dumps archived Recent notes into Trash on first launch;
    // expireOldRecent then runs before emptyOldTrash so newly expired notes
    // spend 30 days in Trash (§28).
    await stampMissingClosedAt();
    await expireOldRecent();
    await emptyOldTrash();
    await discardEmpty(closedBuffers().map((b) => b.id));
    let first = openBuffers()[0];
    if (!first) {
      first = newBufferRecord();
      if (claimedSpaceOnBoot) initialSpaceBlankId = first.id;
      const wsSpace = workspaces.current().space;
      if (wsSpace && spaces.modeOf(wsSpace) !== undefined && keyring.isUnlocked) {
        await initNewSpaceRecord(first, wsSpace).catch((err) => {
          console.log("[vrtti] space window initial note stays local:", err);
        });
      }
      if (claimedSpaceOnBoot && !initialSpaceBlankId) {
        first = openBuffers()[0];
      } else {
        buffers.set(first.id, first);
        await persist(first);
        await workspaces.addTab(first.id);
      }
    }

    const stored = workspaces.current().activeId;
    const target =
      stored && buffers.has(stored) && workspaces.current().tabs.includes(stored)
        ? stored
        : first.id;

    activate(target);
    emit("save", { status: "saved" });
    emit("change");

    // External change detection. Focus is the trigger that matters: the user
    // comes back from the program that wrote the file. The interval only
    // covers a window that never lost focus. Both are no-ops with no file
    // buffers open, so no platform check is needed here.
    window.addEventListener("focus", () => checkExternalChanges());
    setInterval(checkExternalChanges, WATCH_INTERVAL);
    checkExternalChanges();
  }

  return {
    events,
    buffers,
    get activeId() {
      return activeId;
    },
    /** @param {string} id */
    get(id) {
      return buffers.get(id);
    },
    openBuffers,
    closedBuffers,
    recentBuffers,
    closedSpaceBuffers,
    setVisibleFilter,
    trashed,
    restore,
    trashBuffer,
    deleteForever,
    expireOldRecent,
    emptyOldTrash,
    claimSpaceTabs,
    releaseTabs,
    clearClosedAt,
    putSystemRecord,
    keyringRecord,
    sharedSettings,
    writeSharedSettings,
    refreshSharedSettings,
    sharedSettingsPushed,
    load,
    start,
    create,
    close,
    reopen,
    moveTab,
    activate,
    textOf,
    loadedText,
    loadedPreviewHead,
    warmPreviewsFor,
    // The encoded body of any record, read from its file when this window
    // holds none (§23). The one door for a caller that needs the bytes.
    body,
    decodeContent,
    updateContent,
    setSpellOff,
    // For the editor's locked placeholder: a LockedError while the keyring is
    // unlocked means this device is not a recipient, and no prompt can help.
    get isUnlocked() {
      return keyring.isUnlocked;
    },
    encrypt,
    decrypt,
    lockAll,
    reencryptStale,
    encryptedIds,
    unsealPending,
    sealSynced,
    move,
    trash: trashNote,
    setPin,
    pinLock,
    pinUnlock,
    readForBackup,
    idsInSpace,
    encryptForBackup,
    /** @param {string} id */
    isPinLocked(id) {
      const record = buffers.get(id);
      return Boolean(record && isPinLocked(record));
    },
    // Exported for the sync client (architecture.md §13.6): a pull that meets
    // a dirty local record forks it before it adopts the incoming one.
    forkConflict,
    // The sync surface (architecture.md §13.6). The client owns the network
    // and the schedule; every one of these owns a rule about records.
    attachSync,
    clearSync,
    clearPurge,
    applyRemote,
    applyRemoteBatch,
    /** @param {string} space */
    hasLiveSpaceWindow: (space) => liveSpaceWindow(space).then(Boolean),
    loseSpace,
    heldSpaces,
    createFromChange,
    pushPayload,
    dirtyRecords,
    afterPush,
    createFrom,
    setLang,
    setTitle,
    canRenameFile,
    canEncryptFile,
    renameFile,
    diskPath,
    fullPath,
    revealFile,
    createFromFile,
    createFromBlob,
    saveAs,
    saveNow,
    flushAll,
    flushAllWindows,
    replaceFromDisk,
    checkExternalChanges,
    needsReconnect,
    reconnect,
    unlinkFile,
    hasSpaceOverride,
    notifyLine1Exit,
    followSpace,
    convertSpaceStorage,
    hasPinInSpace,
    // For the sync leader, before each push round (§23).
    stampRecentFiles,
    addAttachments,
    removeAttachment,
    restoreAttachment,
    pruneBlobs,
    spaceDirHandle,
    UnavailableError,
    // Large-file session coordination (editor/largefile.js).
    setLargeFileHooks,
    isLargeBuffer,
    notifyLargeEdit,
    noteLargeSaved,
    emitLargeSave,
    saveLargeMemory,
    statFile,
    handleForId: (/** @type {string} */ id) => handleFor(buffers.get(id)),
  };
}
