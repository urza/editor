// @ts-check
// Search in files (architecture.md §16). The sidebar switches to a results
// view over this workspace: its tabs first, then every file under its folders.
// Owns #search-view and the `searching` class on #sidebar; app.css hides the
// lists under that class, and ui/sidebar.js does not know this module exists.
//
// The search runs as the user types, after a pause of TYPE_DELAY (user
// request, 2026-11-20); Enter runs it at once. The folders are disk reads
// through the File System Access API, so a scan per keystroke would walk the
// tree over and over: the pause lets a word finish first, and each new run
// ends the one before it through `generation`.
//
// All user-derived text goes through textContent and append(), never innerHTML:
// a file line is arbitrary text and a <mark> is the only markup a row gets.

import { run } from "../commands/registry.js";
import { hasDisk } from "../model/capabilities.js";
import { titleOf } from "../model/docs.js";
import { isNativeHandle, normalizePathForCompare } from "../storage/native.js";
import { phoneMode } from "./shell.js";

/**
 * One run of the search. Everything a run accumulates lives here, so a
 * cancelled run's numbers can never leak into the one that replaced it.
 * @typedef {Object} Run
 * @property {number} gen       Its generation; a newer one ends this run.
 * @property {string} needle    The literal query string.
 * @property {RegExp} re        The query, escaped, case flag applied.
 * @property {number} len       Match length. Plain text, so it is the query's.
 * @property {boolean} exact    The query was in quotes: case must match.
 * @property {number} hits
 * @property {number} files
 * @property {number} locked    Encrypted documents skipped (§5).
 * @property {boolean} capped   The cap cut the scan short.
 * @property {number} lastYield Timestamp of last main-thread yield.
 * @property {{text: string, folderId?: string}[]} notes  Per-folder trouble.
 * @property {Set<string>} paths      file.path of every tab searched.
 * @property {Set<string>} fullPaths  Normalized native fullPath of every tab searched.
 */

/**
 * Deferred hit record behind `"… N more"`, materialized into DOM only on click.
 * @typedef {{line: string, number: number, col: number, len: number, data: Record<string, string>}} DeferredHit
 */

// The list is a snapshot in the DOM; a search of a source tree can match
// hundreds of thousands of lines, and the sidebar would die building them.
const MAX_HITS = 1000;
// Checked with file.size before the read: a 300 MB video must not be pulled
// into memory only to be found binary.
const MAX_BYTES = 2 * 1024 * 1024;
// Preview budget in characters. One 8000-character minified line must not push
// every other row's text out of the column.
const PREVIEW = 160;
// Characters of the line kept in front of the match when the preview is cut,
// so the row still shows what the match sits in.
const HEAD = 40;
// Milliseconds after the last keystroke before the search runs.
const TYPE_DELAY = 250;
// Hits a file shows before a "… N more" row. One file that matches on every
// line would otherwise push every other file far down the list.
const FILE_HITS = 20;
// Cooperative main-thread slice budget before yielding to input/paint.
const YIELD_BUDGET_MS = 12;

/** @param {string} text */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The field's text as a query. Text in quotes matches case, and the quotes
 * are not part of it (user request, 2026-11-20: this replaced the "Aa"
 * toggle). The closing quote is optional, so the search as you type already
 * matches case while the user types the word. The cost: a search for text
 * that starts with a quote is not possible.
 * @param {string} raw @returns {{text: string, exact: boolean}}
 */
function parseQuery(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"')) return { text: raw, exact: false };
  const end = trimmed.length > 1 && trimmed.endsWith('"') ? -1 : undefined;
  return { text: trimmed.slice(1, end), exact: true };
}

/**
 * @param {{store: ReturnType<import("../model/docs.js").createDocStore>,
 *          folders: ReturnType<import("../model/folders.js").createFolderStore>,
 *          workspaces: ReturnType<import("../model/workspace.js").createWorkspaces>,
 *          editor: ReturnType<import("../editor/editor.js").mountEditor>}} deps
 */
export function mountSearch({ store, folders, workspaces, editor }) {
  const sidebar = /** @type {HTMLElement} */ (document.getElementById("sidebar"));
  const view = /** @type {HTMLElement} */ (document.getElementById("search-view"));
  const form = /** @type {HTMLFormElement} */ (document.getElementById("search-form"));
  const query = /** @type {HTMLInputElement} */ (document.getElementById("search-query"));
  const status = /** @type {HTMLElement} */ (document.getElementById("search-status"));
  const results = /** @type {HTMLElement} */ (document.getElementById("search-results"));

  // Bumped by every new search and by close(). Every await in a scan checks it
  // and returns, so a cancelled scan appends nothing to a list that moved on.
  let generation = 0;

  // The handle behind each folder row on screen, keyed folder id + path. Not a
  // data attribute: a handle is an object, and a dataset holds strings only.
  /** @type {Map<string, any>} */
  const handles = new Map();

  /** @param {string} folderId @param {string} path */
  function handleKey(folderId, path) {
    // NUL is the one byte no file system allows in a name, like the folder
    // store's own cache keys, so no path can forge another key.
    return folderId + "\u0000" + path;
  }

  // ---- The list ------------------------------------------------------------

  /**
   * The line as a row shows it: the indent dropped and a window around the
   * match. The real column stays on the row's dataset; this is display only.
   * @param {string} line @param {number} col @param {number} len
   */
  function preview(line, col, len) {
    const indent = line.length - line.trimStart().length;
    // Keep the indent when the match is inside it: a query that starts with a
    // space would otherwise point past its own text.
    const start = col >= indent ? indent : 0;
    let text = line.slice(start);
    let at = col - start;
    if (at > HEAD) {
      text = "…" + text.slice(at - HEAD);
      at = HEAD + 1;
    }
    // Never shorter than the match itself: a long query stays readable whole.
    const budget = Math.max(PREVIEW, at + len);
    if (text.length > budget) text = text.slice(0, budget) + "…";
    return {
      before: text.slice(0, at),
      match: text.slice(at, at + len),
      after: text.slice(at + len),
    };
  }

  /**
   * @param {string} label @param {Record<string, string>} data
   *   Either `{ id }` for a tab or `{ folderId, path }` for a folder file.
   *   Every row of a group carries it, so a click needs no lookup upwards.
   */
  function fileHeading(label, data) {
    const li = document.createElement("li");
    li.className = "search-file";
    // Focusable like a hit: a click or Enter opens the file at its top.
    li.tabIndex = 0;
    li.textContent = label;
    li.title = label;
    Object.assign(li.dataset, data);
    return li;
  }

  /**
   * @param {string} line @param {number} number @param {number} col
   * @param {number} len @param {Record<string, string>} data
   */
  function hitRow(line, number, col, len, data) {
    const li = document.createElement("li");
    li.className = "search-hit";
    // Focusable, like a tree row: the list is walked with Tab and opened with
    // Enter, and a touch device gets the same target.
    li.tabIndex = 0;
    li.dataset.line = String(number);
    // The column in the original line, not in the preview: the preview trims
    // the indent and may cut the front off, the editor selects in the document.
    li.dataset.col = String(col);
    li.dataset.len = String(len);
    Object.assign(li.dataset, data);
    const parts = preview(line, col, len);
    // Keep title bounded to the snippet: assigning a 57 MB single line to
    // `li.title` would copy megabytes into the DOM attribute table.
    li.title = parts.before + parts.match + parts.after;

    const num = document.createElement("span");
    num.className = "hit-line";
    num.textContent = String(number);
    li.appendChild(num);

    const text = document.createElement("span");
    text.className = "hit-text";
    const mark = document.createElement("mark");
    mark.textContent = parts.match;
    text.append(parts.before, mark, parts.after);
    li.appendChild(text);
    return li;
  }

  /**
   * Append one file's group, when it has hits at all.
   * Pre-checks `text` before scanning lines so non-matching multi-MB files skip
   * line slicing altogether, appends visible rows in one `DocumentFragment`,
   * and defers DOM creation for hits past `FILE_HITS` until `"… N more"` is clicked.
   * @param {Run} run @param {string} label @param {Record<string, string>} data
   * @param {string} text @returns {boolean} Did anything match?
   */
  function addFile(run, label, data, text) {
    if (run.exact ? !text.includes(run.needle) : !run.re.test(text)) return false;

    /** @type {HTMLElement[]} */
    const visible = [];
    /** @type {DeferredHit[]} */
    const deferred = [];
    let pos = 0;
    let lineNo = 1;
    while (pos <= text.length) {
      const nl = text.indexOf("\n", pos);
      const rawEnd = nl < 0 ? text.length : nl;
      const lineEnd = rawEnd > pos && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
      const line = text.slice(pos, lineEnd);
      // One hit per line, like grep: a row is a line, and a second match in it
      // has nowhere of its own to go.
      const col = run.exact ? line.indexOf(run.needle) : line.search(run.re);
      if (col >= 0) {
        if (run.hits >= MAX_HITS) {
          run.capped = true;
          break;
        }
        run.hits++;
        if (visible.length < FILE_HITS) {
          visible.push(hitRow(line, lineNo, col, run.len, data));
        } else {
          deferred.push({ line, number: lineNo, col, len: run.len, data });
        }
      }
      if (nl < 0) break;
      pos = nl + 1;
      lineNo++;
    }

    if (!visible.length) return false;
    run.files++;
    // Groups append as each file finishes, so a slow folder shows its first
    // hits long before the scan ends (architecture.md §16).
    const frag = document.createDocumentFragment();
    frag.appendChild(fileHeading(label, data));
    for (const row of visible) frag.appendChild(row);
    if (deferred.length > 0) {
      const more = document.createElement("li");
      more.className = "search-more";
      more.tabIndex = 0;
      more.textContent = "… " + deferred.length + " more";
      hiddenRows.set(more, deferred);
      frag.appendChild(more);
    }
    results.appendChild(frag);
    return true;
  }

  // Deferred hit metadata behind each "… N more"; DOM nodes are built lazily on click.
  /** @type {WeakMap<Element, DeferredHit[]>} */
  const hiddenRows = new WeakMap();

  /** @param {Element} more */
  function showMore(more) {
    const rest = hiddenRows.get(more) || [];
    const built = rest.map((h) => hitRow(h.line, h.number, h.col, h.len, h.data));
    more.replaceWith(...built);
    // Focus moves to the first new row, or a keyboard user would land on
    // nothing: the row that had it is gone.
    built[0]?.focus();
  }

  /**
   * Yield to the event loop when the current slice spent its frame budget so
   * typing in the search field stays responsive across hundreds of tabs/files.
   * @param {Run} run
   * @returns {Promise<boolean>} false when superseded by a newer search.
   */
  async function maybeYield(run) {
    if (performance.now() - run.lastYield < YIELD_BUDGET_MS) return run.gen === generation;
    await new Promise((resolve) => setTimeout(resolve, 0));
    run.lastYield = performance.now();
    return run.gen === generation;
  }

  /** @param {Run} run @param {boolean} running */
  function paintStatus(run, running) {
    let text = running
      ? "Searching…"
      : run.hits
        ? run.hits + (run.hits === 1 ? " hit in " : " hits in ") +
          run.files + (run.files === 1 ? " file" : " files")
        : "No hits";
    // The only sign that the quotes worked: the field shows the quotes, not
    // the mode.
    if (run.exact) text += " · match case";
    if (run.locked) {
      text += " · " + run.locked +
        (run.locked === 1 ? " locked note skipped" : " locked notes skipped");
    }
    if (run.capped) text += " · stopped at " + MAX_HITS + " hits";

    /** @type {HTMLElement[]} */
    const lines = [];
    const summary = document.createElement("div");
    summary.textContent = text;
    lines.push(summary);
    // A folder that could not be read never reports zero hits: it says why,
    // and a permission gap offers the click that fixes it (architecture.md §16).
    for (const note of run.notes) {
      const line = document.createElement("div");
      line.className = "search-note";
      line.textContent = note.text;
      if (note.folderId) {
        const button = document.createElement("button");
        button.className = "search-reconnect";
        button.type = "button";
        button.dataset.folderId = note.folderId;
        button.textContent = "Reconnect";
        line.append(" ", button);
      }
      lines.push(line);
    }
    status.replaceChildren(...lines);
  }

  // ---- The scan ------------------------------------------------------------

  /**
   * One directory level, depth first, in the order the sidebar draws it.
   * @param {Run} run @param {{id: string, name: string}} folder @param {string} path
   * @returns {Promise<boolean>} false when the scan must stop.
   */
  async function walk(run, folder, path) {
    // Never `force`: a re-list emits "listing" and rebuilds the sidebar's tree
    // DOM under the user's pointer. Search reads the tree the sidebar shows.
    const level = await folders.entries(folder.id, path);
    if (run.gen !== generation) return false;

    for (const entry of level) {
      if (entry.kind === "directory") {
        // .git and .obsidian hold thousands of files nobody searches for.
        if (entry.name.startsWith(".")) continue;
        if (!(await walk(run, folder, entry.path))) return false;
        continue;
      }
      // Never attempt a decode on a guess (architecture.md §5), and the
      // ciphertext holds no readable hit anyway.
      if (entry.name.toLowerCase().endsWith(".age")) continue;
      // The tab holds the unsaved text, the disk holds the old one: a file
      // that is open is searched once, as the tab (architecture.md §16).
      const label = folder.name + "/" + entry.path;
      if (run.paths.has(label)) continue;
      const full = isNativeHandle(entry.handle) ? normalizePathForCompare(entry.handle.fullPath) : "";
      if (full && run.fullPaths.has(full)) continue;

      // The listing is a cache: a file deleted or renamed on disk since the
      // sidebar listed it fails here with NotFoundError, and that one file is
      // what gets skipped, not the whole folder.
      let text;
      try {
        const file = await entry.handle.getFile();
        if (run.gen !== generation) return false;
        if (file.size > MAX_BYTES) continue;
        text = await file.text();
      } catch (err) {
        console.log("[vrtti] search: file skipped", label, err);
        continue;
      }
      if (run.gen !== generation) return false;
      // What grep does. An extension list would be wrong for someone's notes,
      // and a NUL byte in the first kilobyte is what a binary looks like.
      if (text.slice(0, 1024).includes("\0")) continue;

      const data = { folderId: folder.id, path: entry.path };
      if (addFile(run, label, data, text)) {
        // Only for a file on screen: a whole tree of handles would be held
        // alive for rows nobody can click.
        handles.set(handleKey(folder.id, entry.path), entry.handle);
      }
      if (run.capped) return false;
      if (!(await maybeYield(run))) return false;
    }
    return true;
  }

  /** @param {Run} run @returns {Promise<boolean>} false when a newer run took over. */
  async function scanTabs(run) {
    for (const record of store.openBuffers()) {
      // Collected for every tab, hits or not: the folder pass skips a path
      // that is open here even when the tab itself matched nothing.
      if (record.file && record.file.path) run.paths.add(record.file.path);
      if (record.file && typeof store.fullPath === "function") {
        const full = normalizePathForCompare(store.fullPath(record) ?? "");
        if (full) run.fullPaths.add(full);
      }

      // §5: search only sees currently unlocked documents. Nothing here may
      // prompt, so a locked store simply skips them and says how many.
      // A note behind the PIN is not searched either (§27).
      if ((record.enc && !store.isUnlocked) || store.isPinLocked(record.id)) {
        run.locked++;
        continue;
      }
      // Skip large-file tabs and multi-MB unread disk files so Find in Files
      // never pulls 55+ MB onto the main thread; large files have their own
      // off-main-thread Ctrl+F search.
      if (store.isLargeBuffer?.(record.id)) continue;
      if (record.kind === "file" && record.file && typeof record.content !== "string") {
        try {
          const stat = await store.statFile?.(record.id);
          if (stat && stat.size > MAX_BYTES) continue;
        } catch {
          continue;
        }
      }
      // Awaited for every tab: a file-backed tab not shown yet is read from
      // its file here (architecture.md §23), as an encrypted one is decoded.
      let text;
      try {
        text = await store.textOf(record.id);
      } catch (err) {
        // The file cannot be read (a missing file, a lost permission): its
        // row says so already, and there is no text to search.
        if (err && err.name === "UnavailableError") continue;
        // The courier case (§5): ciphertext for another device, which no
        // passphrase on this machine opens. Skip it, and stay quiet. The
        // name, not an instanceof: editor/editor.js reads the same error
        // the same way, and neither of them imports the crypto layer.
        if (!err || err.name !== "LockedError") {
          console.log("[vrtti] search: decode failed", record.id, err);
        }
        run.locked++;
        continue;
      }
      if (run.gen !== generation) return false;

      addFile(run, titleOf(record), { id: record.id }, text);
      if (run.capped) return false;
      if (!(await maybeYield(run))) return false;
    }
    return true;
  }

  /** @param {Run} run */
  async function scanFolders(run) {
    // Without a disk backend there is no directory handle to walk, and
    // folder.openFile is not registered, so a hit row could dispatch into
    // nothing.
    if (!hasDisk) return;
    for (const folder of folders.openFolders()) {
      if (folders.needsReconnect(folder.id)) {
        run.notes.push({
          text: "Folder " + folder.name + " needs a click to reconnect",
          folderId: folder.id,
        });
        continue;
      }
      try {
        if (!(await walk(run, folder, ""))) return;
      } catch (err) {
        // One unreadable folder must not end the search over the others.
        console.log("[vrtti] search: folder failed", folder.name, err);
        run.notes.push({ text: "Folder " + folder.name + " could not be read" });
      }
      if (run.gen !== generation) return;
    }
  }

  async function search() {
    const { text, exact } = parseQuery(query.value);
    // Whitespace alone would match every line of every file on disk. An
    // emptied field also clears the list: with search as you type, rows for
    // a query the user deleted would read as hits for nothing. A lone quote
    // counts as empty: it has nothing to match yet.
    if (!text.trim()) {
      generation++;
      handles.clear();
      results.replaceChildren();
      status.replaceChildren();
      return;
    }

    /** @type {Run} */
    const run = {
      gen: ++generation,
      needle: text,
      // Plain text, not a pattern: §16 keeps regular expressions out of this
      // unit, so the query is escaped and the match length is its length.
      re: new RegExp(escapeRegExp(text), exact ? "" : "i"),
      len: text.length,
      exact,
      hits: 0,
      files: 0,
      locked: 0,
      capped: false,
      lastYield: performance.now(),
      notes: [],
      paths: new Set(),
      fullPaths: new Set(),
    };

    handles.clear();
    results.replaceChildren();
    paintStatus(run, true);

    if (await scanTabs(run)) await scanFolders(run);
    if (run.gen !== generation) return;
    paintStatus(run, false);
  }

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let typeTimer;

  /** Nothing awaits a search, so a failure must not become an unhandled rejection. */
  function startSearch() {
    // A run from Enter, the case toggle or a reconnect replaces the one
    // still waiting for the pause; that one would only repeat it.
    clearTimeout(typeTimer);
    search().catch((err) => console.log("[vrtti] search failed", err));
  }

  // ---- Opening a hit -------------------------------------------------------

  /**
   * Open the file of a hit row and select the hit, or the file of a heading
   * as it is, without a selection.
   * @param {HTMLElement} row
   */
  async function openHit(row) {
    const at = row.classList.contains("search-hit")
      ? {
          line: Number(row.dataset.line),
          col: Number(row.dataset.col),
          len: Number(row.dataset.len),
        }
      : null;
    const id = row.dataset.id;
    // The settings panel covers the editor; a hit opened behind it would be
    // invisible. Close it before activating so the hit's selection and focus
    // land last.
    run("settings.close");
    if (id) {
      // On a phone the note list covers the editor, so close it before
      // activating so the editor sees it is visible (focus and PIN prompt).
      // A no-op on a PC.
      run("sidebar.autoclose");
      // Reopen, not activate: the rows are a snapshot, and the tab may have
      // been closed since the search ran. reopen activates an open tab, puts
      // a Recent buffer back into the tabs, and for a buffer another window
      // owns brings that window forward instead (architecture.md §14).
      await run("buffer.reopen", id);
      if (workspaces.ownerOf(id) !== workspaces.id) return;
      if (at) editor.reveal(id, at);
    } else {
      const folderId = row.dataset.folderId || "";
      const path = row.dataset.path || "";
      const handle = handles.get(handleKey(folderId, path));
      // The results outlived their run (a folder closed, a new search): the
      // row is stale and there is nothing to open.
      if (!handle) return;
      run("sidebar.autoclose");
      const folderName = folders.folders.get(folderId)?.name ?? "";
      // The same path string the sidebar builds, which is also the dedupe key
      // above: the two must agree or a file would be searched twice.
      const record = await run("folder.openFile", {
        handle,
        path: folderName + "/" + path,
      });
      if (!record) return;
      // The file is a tab of another window, which came forward instead
      // (architecture.md §14). This window shows something else, so revealing
      // would select in a document the user never asked for.
      if (workspaces.ownerOf(record.id) !== workspaces.id) return;
      if (at) editor.reveal(record.id, at);
    }
  }

  // One delegated listener, not one per row: a run can put a thousand rows on
  // screen and replace them all on the next run.
  /** @param {EventTarget | null} target */
  function activate(target) {
    const row = target instanceof Element
      ? target.closest(".search-hit, .search-file, .search-more")
      : null;
    if (!(row instanceof HTMLElement)) return false;
    if (row.classList.contains("search-more")) showMore(row);
    else openHit(row).catch((err) => console.log("[vrtti] search: open failed", err));
    return true;
  }
  results.addEventListener("click", (event) => activate(event.target));
  results.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    // Only the focused row itself, as before: Enter is not for its children.
    const row = event.target;
    if (!(row instanceof HTMLElement) || row.tabIndex < 0) return;
    if (activate(row)) event.preventDefault();
  });

  status.addEventListener("click", (event) => {
    const button = event.target;
    if (!(button instanceof HTMLElement)) return;
    if (!button.classList.contains("search-reconnect")) return;
    // The click itself is the user gesture requestPermission needs; a
    // background retry can never get the grant.
    Promise.resolve(run("folder.reconnect", button.dataset.folderId))
      .then((ok) => {
        if (ok) startSearch();
      })
      .catch((err) => console.log("[vrtti] search: reconnect failed", err));
  });

  // ---- The view ------------------------------------------------------------

  function open() {
    // Idempotent on purpose: in the shell the chord can arrive twice, as a menu
    // event on Linux and macOS and as a keydown on Windows, and a toggle would
    // open and close (architecture.md §16).
    // A collapsed sidebar (Alt+B) or a closed drawer is inert, and focus()
    // into it does nothing; the chord is pressed from the editor exactly then.
    run("sidebar.show");
    view.hidden = false;
    sidebar.classList.add("searching");
    query.focus();
    // Selected, not cleared: the last query is usually the next one, and
    // typing replaces it anyway.
    query.select();
  }

  function close() {
    if (view.hidden) return;
    // Stops a scan that is still reading disk, and one still waiting for the
    // typing pause. The rows and the query stay, so the next open shows what
    // was found.
    clearTimeout(typeTimer);
    generation++;
    view.hidden = true;
    sidebar.classList.remove("searching");
    // Back to the text: the view was opened from a chord inside the editor.
    // Not in phone mode: there the view was opened from the note list, which
    // stays on screen over the editor, and a focus on text nobody can see
    // would bring the keyboard up over the list.
    if (!phoneMode()) editor.view.focus();
  }

  view.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    // The drawer closes on Escape too (ui/shell.js, a window listener). The
    // first Escape belongs to the view the user is looking at.
    event.stopPropagation();
    close();
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    startSearch();
  });

  query.addEventListener("input", () => {
    clearTimeout(typeTimer);
    typeTimer = setTimeout(startSearch, TYPE_DELAY);
  });

  const closeButton = /** @type {HTMLElement} */ (document.getElementById("search-close"));
  closeButton.addEventListener("click", () => close());

  // The touch entry point, in the sidebar's action row. Through the command,
  // like every other invoker, so the button and the chord share one path.
  const openButton = /** @type {HTMLElement} */ (document.getElementById("search-open"));
  openButton.addEventListener("click", () => run("search.inFiles"));

  return { open, close, isOpen: () => !view.hidden };
}
