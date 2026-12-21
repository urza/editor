// @ts-check
// Windowed CodeMirror 6 view and Sublime-style chrome for large files.
//
// Owns:
//  - Non-blocking loading progress view inside #editor-host (sidebar and other
//    tabs stay interactive while Rust or the Web Worker streams and indexes).
//  - Lean CodeMirror 6 state over the active 20-96 KiB slice (real line
//    numbers, Mariana theme, word wrap, zero syntax/spellcheck/twemoji stall).
//  - Seamless edge-sliding on scroll/keyboard navigation + full-file virtual
//    scrollbar on desktop.
//  - Full-file Find / Replace (Ctrl+F / Ctrl+H) and Go to Line / Position
//    (Ctrl+G) running off the main thread.
//  - Phone compromise bar (touch Prev/Next/Find/Jump + read-only-by-default
//    above 4 MB with explicit Edit and Save).

import { Annotation, Compartment, EditorState, Prec, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  drawSelection,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  defaultKeymap,
  indentLess,
  insertTab,
  toggleTabFocusMode,
} from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { isFormattableLang } from "./formatters.js";
import { detectFromName, sniff } from "./lang.js";
import { LARGE_SAVE_DELAY_MS, formatBytes, windowCharsFor } from "./largefile.js";
import { largeHighlightExtensions, setLargeHighlightConfig } from "./largehighlight.js";
import { phoneListOpen, phoneMode } from "../ui/shell.js";

/** Marks programmatic window swaps so `updateListener` never echoes them as edits. */
const windowSwapAnnotation = Annotation.define();

/** @type {StateEffect<{ matches: Array<{ from: number, to: number }>, active: { from: number, to: number } | null }>} */
const setSearchHighlights = StateEffect.define();

const matchMark = Decoration.mark({ class: "cm-searchMatch" });
const activeMatchMark = Decoration.mark({ class: "cm-searchMatch cm-searchMatch-selected" });

/** Builds CM6 search match highlight decorations for the active viewport window. */
const searchHighlightField = StateField.define({
  create() {
    return Decoration.none;
  },
  update(deco, tr) {
    if (tr.docChanged) deco = deco.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setSearchHighlights)) {
        const { matches, active } = effect.value;
        const len = tr.state.doc.length;
        /** @type {import("@codemirror/state").Range<Decoration>[]} */
        const ranges = [];
        for (const m of matches) {
          const from = Math.max(0, Math.min(m.from, len));
          const to = Math.max(from, Math.min(m.to, len));
          if (to <= from) continue;
          const isActive = Boolean(active && m.from === active.from && m.to === active.to);
          ranges.push((isActive ? activeMatchMark : matchMark).range(from, to));
        }
        ranges.sort((a, b) => a.from - b.from || a.to - b.to);
        return Decoration.set(ranges, true);
      }
    }
    return deco;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// Edge threshold (px) inside the windowed scroller that triggers a centered slide.
const SCROLL_EDGE_PX = 260;
// Edge threshold (chars) for keyboard caret navigation near a window boundary.
const CARET_EDGE_CHARS = 128;
// Debounce for live full-file search while typing in the Find box.
const FIND_DEBOUNCE_MS = 140;

/**
 * @param {{
 *   host: HTMLElement,
 *   view: EditorView,
 *   store: any,
 *   largeFiles: ReturnType<import("./largefile.js").createLargeFileManager>,
 *   editorEvents: EventTarget,
 *   marianaTheme: import("@codemirror/state").Extension,
 *   wrapCompartment: Compartment,
 *   wrapExtension: () => import("@codemirror/state").Extension,
 *   onBeforeSaveMemory?: (id: string, text: string) => Promise<void>,
 *   onReloadDisk?: (id: string) => void,
 * }} deps
 */
export function mountLargeView({
  host,
  view,
  store,
  largeFiles,
  editorEvents,
  marianaTheme,
  wrapCompartment,
  wrapExtension,
  onBeforeSaveMemory,
  onReloadDisk,
}) {
  const loadingEl = /** @type {HTMLElement} */ (document.getElementById("largefile-loading"));
  const loadNameEl = /** @type {HTMLElement} */ (document.getElementById("lf-load-name"));
  const loadFillEl = /** @type {HTMLElement} */ (document.getElementById("lf-load-fill"));
  const loadMetaEl = /** @type {HTMLElement} */ (document.getElementById("lf-load-meta"));
  const loadCancelBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-load-cancel"));

  const barEl = /** @type {HTMLElement} */ (document.getElementById("largefile-bar"));
  const barInfoEl = /** @type {HTMLElement} */ (document.getElementById("lf-bar-info"));
  const barPrevBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-prev-page"));
  const barNextBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-next-page"));
  const barFindBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-find-btn"));
  const barJumpBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-jump-btn"));
  const barEditBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-edit-btn"));
  const barSaveBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-save-btn"));
  const barReloadBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-reload-btn"));

  const panelEl = /** @type {HTMLElement} */ (document.getElementById("largefile-panel"));
  const findRowEl = /** @type {HTMLElement} */ (document.getElementById("lf-find-row"));
  const findInput = /** @type {HTMLInputElement} */ (document.getElementById("lf-find-input"));
  const findCountEl = /** @type {HTMLElement} */ (document.getElementById("lf-find-count"));
  const findPrevBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-find-prev"));
  const findNextBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-find-next"));
  const findCaseBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-find-case"));
  const replaceToggleBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-replace-toggle"));
  const panelCloseBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-panel-close"));
  const replaceRowEl = /** @type {HTMLElement} */ (document.getElementById("lf-replace-row"));
  const replaceInput = /** @type {HTMLInputElement} */ (document.getElementById("lf-replace-input"));
  const replaceOneBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-replace-one"));
  const replaceAllBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-replace-all"));

  const jumpRowEl = /** @type {HTMLElement} */ (document.getElementById("lf-jump-row"));
  const jumpInput = /** @type {HTMLInputElement} */ (document.getElementById("lf-jump-input"));
  const jumpGoBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-jump-go"));
  const jumpCloseBtn = /** @type {HTMLButtonElement} */ (document.getElementById("lf-jump-close"));

  const scrollTrackEl = /** @type {HTMLElement} */ (document.getElementById("largefile-scrollbar"));
  const scrollThumbEl = /** @type {HTMLElement} */ (document.getElementById("largefile-thumb"));
  const scrollTipEl = /** @type {HTMLElement} */ (document.getElementById("largefile-scroll-tip"));

  const readOnlyCompartment = new Compartment();
  const lineNumberCompartment = new Compartment();

  /** @type {string | null} */
  let activeId = null;
  let sliding = false;
  let draggingThumb = false;
  /** @type {number | null} */
  let pendingThumbRatio = null;
  let thumbLoading = false;
  let suppressScrollSlideUntil = 0;
  /** @type {'none' | 'find' | 'jump'} */
  let panelMode = "none";
  let showReplace = false;
  let matchCase = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let findTimer;

  /** @param {number} startLine */
  function lineNumbersExt(startLine) {
    return lineNumbers({
      formatNumber: (n) => String(startLine + n - 1),
    });
  }

  /** @param {boolean} ro */
  function readOnlyExt(ro) {
    return [EditorView.editable.of(!ro), EditorState.readOnly.of(ro)];
  }

  /** @returns {import("./largefile.js").LargeSession | null} */
  function currentSession() {
    return activeId ? largeFiles.get(activeId) : null;
  }

  /** @param {string} text */
  function emitNotice(text) {
    editorEvents.dispatchEvent(new CustomEvent("notice", { detail: { text } }));
  }

  /**
   * Resolve the syntax/format language for a large-file session from explicit
   * user syntax, filename extension, or sniffing the first 16 KiB window.
   * @param {import("./largefile.js").LargeSession} session
   * @returns {string}
   */
  function resolveSessionLang(session) {
    const record = store.get(session.id);
    let lang = "";
    if (record?.lang && record.langSource === "user") {
      lang = record.lang;
    } else if (record?.file?.name) {
      lang = detectFromName(record.file.name);
    } else {
      const fromName = session.name && session.name.includes(".") ? detectFromName(session.name) : "";
      if (fromName && fromName !== "markdown") {
        lang = fromName;
      } else if (session.window?.windowStart === 0 && session.window.text) {
        lang = sniff(session.window.text.slice(0, 16 * 1024), session.totalUtf16);
      } else if (session.lang && session.lang !== "plain") {
        lang = session.lang;
      } else {
        lang = fromName || "markdown";
      }
    }
    session.lang = lang;
    return lang;
  }

  /** Build a lean CM6 EditorState for a large-file window. @param {import("./largefile.js").LargeSession} session */
  function buildWindowState(session) {
    const win = session.window;
    const text = win ? win.text : "";
    const startLine = win ? win.startLine : 1;
    const winStart = win ? win.windowStart : 0;
    const docLen = text.length;
    const selAnchor = Math.max(0, Math.min(session.anchorUtf16 - winStart, docLen));
    const selHead = Math.max(0, Math.min(session.cursorUtf16 - winStart, docLen));
    const lang = resolveSessionLang(session);
    const startLexState = win?.startLexState ?? 0;

    return EditorState.create({
      doc: text,
      selection: { anchor: selAnchor, head: selHead },
      extensions: [
        lineNumberCompartment.of(lineNumbersExt(startLine)),
        highlightActiveLineGutter(),
        drawSelection(),
        readOnlyCompartment.of(readOnlyExt(session.readOnly)),
        wrapCompartment.of(wrapExtension()),
        indentUnit.of("\t"),
        ...largeHighlightExtensions(lang, startLexState),
        searchHighlightField,
        keymap.of([
          { key: "Tab", run: insertTab, shift: indentLess },
          { key: "Mod-k Mod-d", run: () => (void formatDocument(), true) },
          { key: "Mod-z", run: () => (void undo(), true) },
          { key: "Mod-y", run: () => (void redo(), true) },
          { key: "Mod-Shift-z", run: () => (void redo(), true) },
          { key: "Mod-f", run: () => (openFind(false), true) },
          { key: "Mod-h", run: () => (openFind(true), true) },
          { key: "Mod-g", run: () => (openJump(), true) },
          { key: "Mod-Home", run: () => (void jumpToOffset(0), true) },
          { key: "Mod-End", run: () => (void jumpToOffset(Infinity), true) },
          {
            key: "Escape",
            run: () => {
              if (panelMode !== "none") {
                closePanel();
                return true;
              }
              return false;
            },
          },
          ...defaultKeymap.filter((b) => b.run !== toggleTabFocusMode),
        ]),
        Prec.lowest(
          EditorView.domEventHandlers({ keydown: (event) => event.key === "Escape" })
        ),
        marianaTheme,
        EditorView.updateListener.of((update) => {
          const s = currentSession();
          if (!s || s.id !== session.id || s.status !== "ready" || !s.window) return;

          const isSwap = update.transactions.some((tr) => tr.annotation(windowSwapAnnotation));
          if (update.docChanged && !isSwap) {
            const wStart = s.window.windowStart;
            /** @type {Array<{ from: number, to: number, insert: string }>} */
            const edits = [];
            let delta = 0;
            update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
              const ins = inserted.toString();
              edits.push({ from: wStart + fromA, to: wStart + toA, insert: ins });
              delta += ins.length - (toA - fromA);
            });
            if (edits.length > 0) {
              s.window.windowEnd = Math.max(s.window.windowStart, s.window.windowEnd + delta);
              s.totalUtf16 = Math.max(0, s.totalUtf16 + delta);
              s.dirty = true;
              void largeFiles.applyEdits(s.id, edits);
              scheduleSave(s);
              renderBar(s);
              store.notifyLargeEdit?.(s.id);
            }
          }

          if (update.docChanged || update.selectionSet) {
            const wStart = s.window.windowStart;
            const main = update.state.selection.main;
            s.anchorUtf16 = wStart + main.anchor;
            s.cursorUtf16 = wStart + main.head;
            updateScrollbar(s);
            renderBar(s);
            editorEvents.dispatchEvent(new CustomEvent("update", { detail: { docChanged: update.docChanged } }));

            // Slide window if keyboard selection reached a non-EOF/non-BOF edge.
            if (!isSwap && !sliding && update.selectionSet) {
              const isSelectEvent = update.transactions.some((tr) => tr.isUserEvent("select"));
              if (isSelectEvent) {
                const len = update.state.doc.length;
                if (main.head < CARET_EDGE_CHARS && wStart > 0) {
                  void slideCenteredOn(s.id, s.cursorUtf16, { focusCaret: true });
                } else if (main.head > len - CARET_EDGE_CHARS && s.window.windowEnd < s.totalUtf16) {
                  void slideCenteredOn(s.id, s.cursorUtf16, { focusCaret: true });
                }
              }
            }
          }
        }),
      ],
    });
  }

  /** @param {import("./largefile.js").LargeSession} session */
  function scheduleSave(session) {
    if (session.manualSaveOnly) return;
    if (session.saveTimer !== null) clearTimeout(session.saveTimer);
    session.saveTimer = setTimeout(() => {
      session.saveTimer = null;
      void saveSession(session.id);
    }, LARGE_SAVE_DELAY_MS);
  }

  /** @param {string} id @param {{ force?: boolean }} [opts] */
  async function saveSession(id, opts = {}) {
    const s = largeFiles.get(id);
    if (!s || s.status !== "ready") return { ok: false };
    const record = store.get(id);
    const res = await largeFiles.save(id, {
      expectedMtime: record?.file?.mtime ?? s.mtime,
      force: opts.force,
      saveMemory: onBeforeSaveMemory ? (text) => onBeforeSaveMemory(id, text) : undefined,
    });
    if (res.ok && typeof res.mtime === "number") {
      await store.noteLargeSaved?.(id, res.mtime);
    }
    if (activeId === id) renderBar(s);
    return res;
  }

  /**
   * Highlight every occurrence of the active Find query inside the visible
   * 20-96 KiB window synchronously (< 0.1 ms) so highlights never wait for a
   * second full-file search after jumping or scrolling.
   * @param {import("./largefile.js").LargeSession} session
   */
  function applyWindowHighlights(session) {
    if (!session?.window || activeId !== session.id) return;
    const winStart = session.window.windowStart;
    const winEnd = session.window.windowEnd;
    const query = session.search.query;
    /** @type {Array<{ from: number, to: number }>} */
    const localMatches = [];
    if (query) {
      const text = view.state.doc.toString();
      const hay = session.search.matchCase ? text : text.toLowerCase();
      const needle = session.search.matchCase ? query : query.toLowerCase();
      const nlen = needle.length;
      if (nlen > 0) {
        let idx = hay.indexOf(needle, 0);
        while (idx >= 0 && localMatches.length < 2000) {
          localMatches.push({ from: idx, to: idx + nlen });
          idx = hay.indexOf(needle, idx + nlen);
        }
      }
    }
    const act = session.search.activeMatch;
    const localActive =
      act && act.to > winStart && act.from < winEnd
        ? { from: act.from - winStart, to: act.to - winStart }
        : null;
    view.dispatch({
      effects: setSearchHighlights.of({ matches: localMatches, active: localActive }),
      annotations: windowSwapAnnotation.of(true),
    });
  }

  /** Replace the CM6 window text in-place while preserving focus and layout. */
  function swapWindowIntoView(session, win, opts = {}) {
    if (activeId !== session.id) return;
    suppressScrollSlideUntil = performance.now() + 180;
    const docLen = win.text.length;
    const anchor = Math.max(0, Math.min((opts.anchorUtf16 ?? session.anchorUtf16) - win.windowStart, docLen));
    const head = Math.max(0, Math.min((opts.cursorUtf16 ?? session.cursorUtf16) - win.windowStart, docLen));

    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: win.text },
      selection: { anchor, head },
      effects: [
        lineNumberCompartment.reconfigure(lineNumbersExt(win.startLine)),
        readOnlyCompartment.reconfigure(readOnlyExt(session.readOnly)),
        setLargeHighlightConfig.of({
          lang: session.lang || "plain",
          startLexState: win.startLexState ?? 0,
        }),
      ],
      annotations: windowSwapAnnotation.of(true),
    });

    if (opts.scrollToSelection) {
      view.dispatch({
        effects: EditorView.scrollIntoView(head, { y: "center" }),
        annotations: windowSwapAnnotation.of(true),
      });
    } else if (typeof opts.anchorGlobal === "number") {
      // Keep the anchored text glued at the same visual Y after an edge slide.
      const localAnchor = Math.max(0, Math.min(opts.anchorGlobal - win.windowStart, docLen));
      requestAnimationFrame(() => {
        if (activeId !== session.id) return;
        const scroller = view.scrollDOM;
        const targetOffsetPx = opts.anchorOffsetPx ?? 0;
        if (win.isLongLine) {
          const coords = view.coordsAtPos(localAnchor);
          const scRect = scroller.getBoundingClientRect();
          if (coords) {
            scroller.scrollTop += coords.top - scRect.top - targetOffsetPx;
          }
        } else {
          const block = view.lineBlockAt(localAnchor);
          scroller.scrollTop = Math.max(0, block.top - targetOffsetPx);
        }
        session.scrollTop = scroller.scrollTop;
        updateScrollbar(session);
      });
    } else if (typeof opts.scrollTop === "number") {
      view.scrollDOM.scrollTop = opts.scrollTop;
    }

    applyWindowHighlights(session);
    updateScrollbar(session);
    renderBar(session);
    editorEvents.dispatchEvent(new CustomEvent("update", { detail: { docChanged: false } }));
  }

  /**
   * Slide the active window centered around `globalOffset`.
   * @param {string} id
   * @param {number} globalOffset
   * @param {{ anchorGlobal?: number, anchorOffsetPx?: number, focusCaret?: boolean, scrollToSelection?: boolean, targetLine?: number }} [opts]
   */
  async function slideCenteredOn(id, globalOffset, opts = {}) {
    if (sliding) return;
    const s = largeFiles.get(id);
    if (!s || s.status !== "ready" || activeId !== id) return;
    sliding = true;
    try {
      const clamped = Math.max(0, Math.min(globalOffset, s.totalUtf16));
      const win = await largeFiles.fetchWindow(id, {
        centerUtf16: clamped,
        targetLine: opts.targetLine,
        snapLine: true,
      });
      if (!win || activeId !== id) return;
      swapWindowIntoView(s, win, {
        anchorGlobal: opts.anchorGlobal,
        anchorOffsetPx: opts.anchorOffsetPx,
        cursorUtf16: opts.focusCaret ? clamped : s.cursorUtf16,
        anchorUtf16: opts.focusCaret ? clamped : s.anchorUtf16,
        scrollToSelection: opts.scrollToSelection || opts.focusCaret,
      });
    } finally {
      sliding = false;
    }
  }

  // ---- Loading UI -----------------------------------------------------------

  /** @param {import("./largefile.js").LargeSession} session */
  function renderLoading(session) {
    if (activeId !== session.id) return;
    if (session.status === "loading") {
      loadingEl.hidden = false;
      loadNameEl.textContent = session.name;
      const pct =
        session.totalBytes > 0
          ? Math.min(100, Math.round((session.loadedBytes / session.totalBytes) * 100))
          : 0;
      loadFillEl.style.width = pct + "%";
      const loadedStr = formatBytes(session.loadedBytes);
      const totalStr = formatBytes(session.totalBytes);
      loadMetaEl.textContent =
        pct >= 100
          ? `Indexing ${totalStr}…`
          : `Loading ${pct}% · ${loadedStr} / ${totalStr}`;
      loadCancelBtn.hidden = false;
    } else if (session.formatting) {
      loadingEl.hidden = false;
      loadNameEl.textContent = session.name;
      const total = session.formatTotalBytes || session.totalBytes;
      const pct =
        total > 0 ? Math.min(100, Math.round((session.formatDoneBytes / total) * 100)) : 0;
      loadFillEl.style.width = pct + "%";
      const doneStr = formatBytes(session.formatDoneBytes);
      const totalStr = formatBytes(total);
      loadMetaEl.textContent =
        pct >= 100
          ? `Indexing ${totalStr}…`
          : `Formatting ${pct}% · ${doneStr} / ${totalStr}`;
      loadCancelBtn.hidden = false;
    } else if (session.status === "error") {
      loadingEl.hidden = false;
      loadNameEl.textContent = session.name;
      loadFillEl.style.width = "0%";
      loadMetaEl.textContent = "Could not open file: " + (session.errorMessage || "read failed");
      loadCancelBtn.hidden = true;
    } else {
      loadingEl.hidden = true;
    }
  }

  loadCancelBtn.addEventListener("click", () => {
    const s = currentSession();
    if (!s) return;
    if (s.formatting) {
      void largeFiles.cancelFormat(s.id);
      return;
    }
    if (s.status !== "loading") return;
    const id = s.id;
    void largeFiles.cancel(id).then(() => {
      // Close the newly-opened tab if it has never loaded any content yet.
      const rec = store.get(id);
      if (rec && typeof rec.content !== "string") {
        void store.close(id);
      }
    });
  });

  // ---- Top bar (phone compromise controls + desktop conflict notice) --------

  /** @param {import("./largefile.js").LargeSession} session */
  function renderBar(session) {
    if (activeId !== session.id || session.status !== "ready" || !session.window) {
      barEl.hidden = true;
      return;
    }
    const isPhone = phoneMode();
    const show = isPhone || session.externalConflict || session.readOnly;
    barEl.hidden = !show;
    if (!show) return;

    const pct =
      session.totalUtf16 > 0
        ? Math.min(100, Math.round(((session.window.windowStart + session.window.windowEnd) / 2 / session.totalUtf16) * 100))
        : 0;
    const sizeText = formatBytes(session.totalBytes);

    if (session.externalConflict) {
      barInfoEl.textContent = `File changed on disk (${sizeText})`;
    } else if (session.readOnly) {
      barInfoEl.textContent = isPhone ? `Read-only · ${sizeText}` : `${sizeText} · ${pct}% · Read-only`;
    } else {
      barInfoEl.textContent = `${sizeText} · ${pct}%`;
    }

    barPrevBtn.hidden = !isPhone;
    barNextBtn.hidden = !isPhone;
    barPrevBtn.disabled = session.window.windowStart <= 0;
    barNextBtn.disabled = session.window.windowEnd >= session.totalUtf16;
    barFindBtn.hidden = !isPhone;
    barJumpBtn.hidden = !isPhone;
    barEditBtn.hidden = !session.readOnly;
    barSaveBtn.hidden = !(session.externalConflict || (session.manualSaveOnly && !session.readOnly && session.dirty));
    barSaveBtn.textContent = session.externalConflict ? "Overwrite" : "Save";
    barReloadBtn.hidden = !session.externalConflict;
  }

  barPrevBtn.addEventListener("click", () => {
    const s = currentSession();
    if (!s?.window) return;
    const step = Math.max(4096, Math.floor((s.window.windowEnd - s.window.windowStart) * 0.75));
    void jumpToOffset(Math.max(0, s.window.windowStart - Math.floor(step / 2)));
  });
  barNextBtn.addEventListener("click", () => {
    const s = currentSession();
    if (!s?.window) return;
    const step = Math.max(4096, Math.floor((s.window.windowEnd - s.window.windowStart) * 0.75));
    void jumpToOffset(Math.min(s.totalUtf16, s.window.windowEnd + Math.floor(step / 2)));
  });
  barFindBtn.addEventListener("click", () => openFind(false));
  barJumpBtn.addEventListener("click", () => openJump());
  barEditBtn.addEventListener("click", () => {
    const s = currentSession();
    if (!s) return;
    largeFiles.setReadOnly(s.id, false);
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(readOnlyExt(false)),
      annotations: windowSwapAnnotation.of(true),
    });
    renderBar(s);
    view.focus();
  });
  barSaveBtn.addEventListener("click", () => {
    const s = currentSession();
    if (!s) return;
    void saveSession(s.id, { force: s.externalConflict });
  });
  barReloadBtn.addEventListener("click", () => {
    const s = currentSession();
    if (!s) return;
    onReloadDisk?.(s.id);
  });

  // ---- Full-file virtual scrollbar ------------------------------------------

  /** @param {import("./largefile.js").LargeSession} session */
  function updateScrollbar(session) {
    if (activeId !== session.id || session.status !== "ready" || !session.window || phoneMode()) {
      scrollTrackEl.hidden = true;
      return;
    }
    const win = session.window;
    const hasMore = win.windowStart > 0 || win.windowEnd < session.totalUtf16;
    scrollTrackEl.hidden = !hasMore;
    if (!hasMore) return;

    // Align the virtual scrollbar track cleanly with .cm-editor below any open
    // top bar or Find/Jump panel so it never covers the panel's close button.
    const nextTop = view.dom.offsetTop + "px";
    if (scrollTrackEl.style.top !== nextTop) scrollTrackEl.style.top = nextTop;
    const trackH = scrollTrackEl.clientHeight;
    if (trackH <= 0) return;

    const scroller = view.scrollDOM;
    const maxLocalScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
    const localFrac = Math.max(0, Math.min(1, scroller.scrollTop / maxLocalScroll));
    const winSpan = Math.max(1, win.windowEnd - win.windowStart);
    const approxPos = win.windowStart + localFrac * winSpan;
    const globalRatio =
      session.totalUtf16 > 0 ? Math.max(0, Math.min(1, approxPos / session.totalUtf16)) : 0;

    const thumbH = Math.max(28, Math.min(trackH * 0.4, (winSpan / Math.max(1, session.totalUtf16)) * trackH));
    const top = globalRatio * Math.max(0, trackH - thumbH);
    scrollThumbEl.style.height = thumbH.toFixed(1) + "px";
    scrollThumbEl.style.transform = `translateY(${top.toFixed(1)}px)`;
  }

  /** @param {number} ratio */
  function scrubToRatio(ratio) {
    const s = currentSession();
    if (!s || s.status !== "ready") return;
    const clamped = Math.max(0, Math.min(1, ratio));
    const trackH = scrollTrackEl.clientHeight;
    const thumbH = scrollThumbEl.offsetHeight || 28;
    const top = clamped * Math.max(0, trackH - thumbH);
    scrollThumbEl.style.transform = `translateY(${top.toFixed(1)}px)`;

    const pct = Math.round(clamped * 100);
    if (s.totalLines > 50) {
      const targetLine = 1 + Math.round(clamped * (s.totalLines - 1));
      scrollTipEl.textContent = `Line ${targetLine.toLocaleString()} · ${pct}%`;
    } else {
      const approxBytes = Math.round(clamped * s.totalBytes);
      scrollTipEl.textContent = `${formatBytes(approxBytes)} · ${pct}%`;
    }
    scrollTipEl.style.top = Math.max(4, Math.min(trackH - 28, top)).toFixed(0) + "px";
    scrollTipEl.hidden = false;

    pendingThumbRatio = clamped;
    if (!thumbLoading) void flushThumbScrub();
  }

  async function flushThumbScrub() {
    if (thumbLoading) return;
    thumbLoading = true;
    try {
      while (pendingThumbRatio !== null) {
        const ratio = pendingThumbRatio;
        pendingThumbRatio = null;
        const s = currentSession();
        if (!s || s.status !== "ready") break;
        const multiLine = s.totalLines > 50;
        const targetLine = multiLine ? 1 + Math.round(ratio * (s.totalLines - 1)) : undefined;
        const centerUtf16 = Math.round(ratio * s.totalUtf16);
        const win = await largeFiles.fetchWindow(s.id, {
          centerUtf16,
          targetLine,
          snapLine: true,
        });
        if (!win || activeId !== s.id) break;
        const docLen = win.text.length;
        const localFrac =
          win.windowEnd > win.windowStart
            ? Math.max(0, Math.min(1, (centerUtf16 - win.windowStart) / (win.windowEnd - win.windowStart)))
            : 0;
        swapWindowIntoView(s, win, {
          cursorUtf16: centerUtf16,
          anchorUtf16: centerUtf16,
          scrollTop: 0,
        });
        const scroller = view.scrollDOM;
        const maxLocal = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        scroller.scrollTop = Math.round(localFrac * maxLocal);
        s.scrollTop = scroller.scrollTop;
        // Re-sync thumb position visually without jumping during active drag.
        if (!draggingThumb) updateScrollbar(s);
        // Yield a frame so rapid drag paints smoothly at 60 FPS.
        if (pendingThumbRatio !== null) {
          await new Promise((r) => requestAnimationFrame(r));
        }
      }
    } finally {
      thumbLoading = false;
    }
  }

  scrollTrackEl.addEventListener("pointerdown", (event) => {
    const s = currentSession();
    if (!s || s.status !== "ready") return;
    event.preventDefault();
    draggingThumb = true;
    scrollTrackEl.classList.add("dragging");
    scrollTrackEl.setPointerCapture(event.pointerId);
    const rect = scrollTrackEl.getBoundingClientRect();
    scrubToRatio((event.clientY - rect.top) / Math.max(1, rect.height));
  });

  scrollTrackEl.addEventListener("pointermove", (event) => {
    if (!draggingThumb) return;
    const rect = scrollTrackEl.getBoundingClientRect();
    scrubToRatio((event.clientY - rect.top) / Math.max(1, rect.height));
  });

  /** @param {PointerEvent} event */
  function endThumbDrag(event) {
    if (!draggingThumb) return;
    draggingThumb = false;
    scrollTrackEl.classList.remove("dragging");
    scrollTipEl.hidden = true;
    try {
      scrollTrackEl.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore release when pointer already ended.
    }
  }
  scrollTrackEl.addEventListener("pointerup", endThumbDrag);
  scrollTrackEl.addEventListener("pointercancel", endThumbDrag);

  // ---- Native scroller edge-slide listener ----------------------------------

  view.scrollDOM.addEventListener(
    "scroll",
    () => {
      const s = currentSession();
      if (!s || s.status !== "ready" || !s.window) return;
      const scroller = view.scrollDOM;
      s.scrollTop = scroller.scrollTop;
      if (!draggingThumb) updateScrollbar(s);

      if (sliding || draggingThumb || performance.now() < suppressScrollSlideUntil) return;
      const win = s.window;
      const distTop = scroller.scrollTop;
      const distBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const needUp = distTop < SCROLL_EDGE_PX && win.windowStart > 0;
      const needDown = distBottom < SCROLL_EDGE_PX && win.windowEnd < s.totalUtf16;
      if (!needUp && !needDown) return;

      const scRect = scroller.getBoundingClientRect();
      let anchorLocal = 0;
      let anchorOffsetPx = 0;
      if (win.isLongLine) {
        const pos = view.posAtCoords({ x: scRect.left + 12, y: scRect.top + 12 });
        if (pos !== null) {
          anchorLocal = pos;
          const coords = view.coordsAtPos(pos);
          if (coords) anchorOffsetPx = coords.top - scRect.top;
        } else {
          const frac = scroller.scrollTop / Math.max(1, scroller.scrollHeight);
          anchorLocal = Math.round(frac * view.state.doc.length);
        }
      } else {
        const block = view.lineBlockAtHeight(scroller.scrollTop);
        anchorLocal = block.from;
        anchorOffsetPx = block.top - scroller.scrollTop;
      }

      const anchorGlobal = win.windowStart + anchorLocal;
      void slideCenteredOn(s.id, anchorGlobal, { anchorGlobal, anchorOffsetPx });
    },
    { passive: true }
  );

  // ---- Find / Replace / Jump Panel ------------------------------------------

  /** @param {boolean} withReplace */
  function openFind(withReplace = false) {
    const s = currentSession();
    if (!s || s.status !== "ready") return;
    panelMode = "find";
    showReplace = withReplace && !s.readOnly;
    panelEl.hidden = false;
    findRowEl.hidden = false;
    jumpRowEl.hidden = true;
    replaceRowEl.hidden = !showReplace;
    replaceToggleBtn.hidden = s.readOnly;
    replaceToggleBtn.setAttribute("aria-expanded", String(showReplace));

    // Pre-fill from a short single-line selection if the user highlighted a token.
    const sel = view.state.selection.main;
    if (!sel.empty && sel.to - sel.from <= 120) {
      const picked = view.state.sliceDoc(sel.from, sel.to);
      if (!picked.includes("\n")) findInput.value = picked;
    } else if (s.search.query && !findInput.value) {
      findInput.value = s.search.query;
    }
    findInput.focus();
    findInput.select();
    updateScrollbar(s);
    if (findInput.value) void runSearch(1, false);
  }

  function openJump() {
    const s = currentSession();
    if (!s || s.status !== "ready") return;
    panelMode = "jump";
    panelEl.hidden = false;
    findRowEl.hidden = true;
    replaceRowEl.hidden = true;
    jumpRowEl.hidden = false;
    jumpInput.placeholder =
      s.totalLines > 1
        ? `Line (1-${s.totalLines.toLocaleString()}), %, or @offset`
        : `Percent (0-100%) or @offset (0-${s.totalUtf16.toLocaleString()})`;
    jumpInput.value = "";
    jumpInput.focus();
    updateScrollbar(s);
  }

  function closePanel() {
    if (panelMode === "none") return;
    panelMode = "none";
    panelEl.hidden = true;
    const s = currentSession();
    if (s && s.status === "ready") updateScrollbar(s);
    if (!phoneListOpen()) view.focus();
  }

  /** @param {number} direction 1 = forward, -1 = backward @param {boolean} advance */
  async function runSearch(direction = 1, advance = false) {
    const s = currentSession();
    if (!s || s.status !== "ready" || !s.window) return;
    const query = findInput.value;
    if (!query) {
      s.search = {
        query: "",
        matchCase,
        totalMatches: 0,
        capped: false,
        activeIndex: null,
        activeMatch: null,
        windowMatches: [],
      };
      findCountEl.textContent = "";
      applyWindowHighlights(s);
      return;
    }

    findCountEl.textContent = "Searching…";
    let from = s.cursorUtf16;
    if (advance && s.search.activeMatch && s.search.query === query) {
      from = direction >= 0 ? s.search.activeMatch.to : s.search.activeMatch.from;
    }
    const res = await largeFiles.search(s.id, {
      query,
      matchCase,
      fromUtf16: from,
      direction,
    });
    if (!res || res.cancelled || activeId !== s.id) return;

    if (res.totalMatches === 0) {
      findCountEl.textContent = "No matches";
      applyWindowHighlights(s);
      return;
    }
    const totalLabel = res.capped
      ? res.totalMatches.toLocaleString() + "+"
      : res.totalMatches.toLocaleString();
    const curIdx = res.activeIndex !== null ? (res.activeIndex + 1).toLocaleString() : "?";
    findCountEl.textContent = `${curIdx} / ${totalLabel}`;

    const match = res.activeMatch;
    if (match) {
      await revealGlobalRange(s.id, match.from, match.to);
    } else {
      applyWindowHighlights(s);
    }
  }

  /**
   * Jump the window (if needed) to show and select `[fromUtf16, toUtf16]`.
   * @param {string} id @param {number} fromUtf16 @param {number} toUtf16
   */
  async function revealGlobalRange(id, fromUtf16, toUtf16) {
    const s = largeFiles.get(id);
    if (!s || s.status !== "ready" || !s.window || activeId !== id) return;
    const win = s.window;
    if (fromUtf16 >= win.windowStart && toUtf16 <= win.windowEnd) {
      const localFrom = fromUtf16 - win.windowStart;
      const localTo = toUtf16 - win.windowStart;
      s.anchorUtf16 = fromUtf16;
      s.cursorUtf16 = toUtf16;
      view.dispatch({
        selection: { anchor: localFrom, head: localTo },
        effects: EditorView.scrollIntoView(localFrom, { y: "center" }),
        annotations: windowSwapAnnotation.of(true),
      });
      applyWindowHighlights(s);
      return;
    }
    const nextWin = await largeFiles.fetchWindow(id, {
      centerUtf16: fromUtf16,
      snapLine: true,
    });
    if (!nextWin || activeId !== id) return;
    s.anchorUtf16 = fromUtf16;
    s.cursorUtf16 = toUtf16;
    swapWindowIntoView(s, nextWin, {
      anchorUtf16: fromUtf16,
      cursorUtf16: toUtf16,
      scrollToSelection: true,
    });
  }

  findInput.addEventListener("input", () => {
    clearTimeout(findTimer);
    findTimer = setTimeout(() => void runSearch(1, false), FIND_DEBOUNCE_MS);
  });
  findInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      clearTimeout(findTimer);
      void runSearch(event.shiftKey ? -1 : 1, true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closePanel();
    }
  });
  findNextBtn.addEventListener("click", () => void runSearch(1, true));
  findPrevBtn.addEventListener("click", () => void runSearch(-1, true));
  findCaseBtn.addEventListener("click", () => {
    matchCase = !matchCase;
    findCaseBtn.setAttribute("aria-pressed", String(matchCase));
    if (findInput.value) void runSearch(1, false);
  });
  replaceToggleBtn.addEventListener("click", () => {
    showReplace = !showReplace;
    replaceRowEl.hidden = !showReplace;
    replaceToggleBtn.setAttribute("aria-expanded", String(showReplace));
    if (showReplace) replaceInput.focus();
  });
  panelCloseBtn.addEventListener("click", closePanel);

  replaceOneBtn.addEventListener("click", async () => {
    const s = currentSession();
    if (!s || s.status !== "ready" || s.readOnly || !s.window) return;
    const m = s.search.activeMatch;
    if (!m) {
      await runSearch(1, false);
      return;
    }
    const rep = replaceInput.value;
    await revealGlobalRange(s.id, m.from, m.to);
    const win = s.window;
    if (m.from >= win.windowStart && m.to <= win.windowEnd) {
      const localFrom = m.from - win.windowStart;
      const localTo = m.to - win.windowStart;
      view.dispatch({
        changes: { from: localFrom, to: localTo, insert: rep },
        selection: { anchor: localFrom + rep.length },
      });
      // Move straight to the next match after replacing.
      s.cursorUtf16 = m.from + rep.length;
      await runSearch(1, false);
    }
  });

  replaceAllBtn.addEventListener("click", async () => {
    const s = currentSession();
    if (!s || s.status !== "ready" || s.readOnly || !findInput.value) return;
    findCountEl.textContent = "Replacing…";
    const res = await largeFiles.replaceAll(s.id, {
      query: findInput.value,
      replacement: replaceInput.value,
      matchCase,
      centerUtf16: s.cursorUtf16,
    });
    if (!res || activeId !== s.id) return;
    if (res.window) swapWindowIntoView(s, res.window, { scrollToSelection: false });
    findCountEl.textContent = `${res.replaced.toLocaleString()} replaced`;
    if (res.replaced > 0) {
      scheduleSave(s);
      store.notifyLargeEdit?.(s.id);
    }
  });

  async function executeJump() {
    const s = currentSession();
    if (!s || s.status !== "ready") return;
    const raw = jumpInput.value.trim();
    if (!raw) return;
    if (raw.endsWith("%")) {
      const pct = parseFloat(raw.slice(0, -1));
      if (Number.isFinite(pct)) {
        const clamped = Math.max(0, Math.min(100, pct)) / 100;
        await jumpToOffset(Math.round(clamped * s.totalUtf16));
        closePanel();
      }
      return;
    }
    if (raw.startsWith("@")) {
      const off = parseInt(raw.slice(1).replace(/[,\s_]/g, ""), 10);
      if (Number.isFinite(off)) {
        await jumpToOffset(Math.max(0, off));
        closePanel();
      }
      return;
    }
    const line = parseInt(raw.replace(/[,\s_]/g, ""), 10);
    if (Number.isFinite(line) && line >= 1) {
      await jumpToLine(line);
      closePanel();
    }
  }

  jumpGoBtn.addEventListener("click", () => void executeJump());
  jumpInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void executeJump();
    } else if (event.key === "Escape") {
      event.preventDefault();
      closePanel();
    }
  });
  jumpCloseBtn.addEventListener("click", closePanel);

  // ---- Navigation & History Commands ----------------------------------------

  /** @param {number} offsetUtf16 */
  async function jumpToOffset(offsetUtf16) {
    const s = currentSession();
    if (!s || s.status !== "ready") return;
    const target = Math.max(0, Math.min(offsetUtf16, s.totalUtf16));
    s.cursorUtf16 = target;
    s.anchorUtf16 = target;
    const win = await largeFiles.fetchWindow(s.id, { centerUtf16: target, snapLine: true });
    if (!win || activeId !== s.id) return;
    swapWindowIntoView(s, win, {
      anchorUtf16: target,
      cursorUtf16: target,
      scrollToSelection: true,
    });
    if (!phoneListOpen()) view.focus();
  }

  /** @param {number} lineNo */
  async function jumpToLine(lineNo) {
    const s = currentSession();
    if (!s || s.status !== "ready") return;
    const clampedLine = Math.max(1, Math.min(lineNo, s.totalLines));
    const win = await largeFiles.fetchWindow(s.id, { targetLine: clampedLine, snapLine: true });
    if (!win || activeId !== s.id) return;
    // Locate the requested line inside the returned window.
    const relLine = Math.max(1, clampedLine - win.startLine + 1);
    let localPos = 0;
    let cur = 1;
    while (cur < relLine) {
      const nl = win.text.indexOf("\n", localPos);
      if (nl < 0) break;
      localPos = nl + 1;
      cur++;
    }
    const target = win.windowStart + localPos;
    s.cursorUtf16 = target;
    s.anchorUtf16 = target;
    swapWindowIntoView(s, win, {
      anchorUtf16: target,
      cursorUtf16: target,
      scrollToSelection: true,
    });
    if (!phoneListOpen()) view.focus();
  }

  async function undo() {
    const s = currentSession();
    if (!s || s.status !== "ready" || s.readOnly) return;
    const res = await largeFiles.undo(s.id);
    if (!res?.ok || !res.window || activeId !== s.id) return;
    swapWindowIntoView(s, res.window, {
      anchorUtf16: res.cursorUtf16,
      cursorUtf16: res.cursorUtf16,
      scrollToSelection: true,
    });
    scheduleSave(s);
    store.notifyLargeEdit?.(s.id);
  }

  async function redo() {
    const s = currentSession();
    if (!s || s.status !== "ready" || s.readOnly) return;
    const res = await largeFiles.redo(s.id);
    if (!res?.ok || !res.window || activeId !== s.id) return;
    swapWindowIntoView(s, res.window, {
      anchorUtf16: res.cursorUtf16,
      cursorUtf16: res.cursorUtf16,
      scrollToSelection: true,
    });
    scheduleSave(s);
    store.notifyLargeEdit?.(s.id);
  }

  async function formatDocument() {
    const s = currentSession();
    if (!s || s.status !== "ready" || s.formatting) return false;
    if (s.readOnly) {
      emitNotice("Read-only file. Tap Edit first.");
      return true;
    }
    const lang = resolveSessionLang(s);
    if (!isFormattableLang(lang)) return false;

    const res = await largeFiles.format(s.id, { lang, cursorUtf16: s.cursorUtf16 });
    if (!res.ok) {
      if (res.reason === "phone-too-large") {
        emitNotice("File too large to format on phone");
      } else if (res.reason === "unsupported") {
        emitNotice(res.message || "Update desktop app to format large files");
      } else if (res.reason === "error") {
        emitNotice("Could not format file");
      }
      return true;
    }
    if (res.changed && res.window) {
      if (activeId === s.id) {
        swapWindowIntoView(s, res.window, {
          anchorUtf16: s.cursorUtf16,
          cursorUtf16: s.cursorUtf16,
          scrollToSelection: true,
        });
        if (!phoneListOpen() && !s.readOnly) view.focus();
      }
      scheduleSave(s);
      store.notifyLargeEdit?.(s.id);
    }
    return true;
  }

  /** @param {string} id @param {string} lang */
  function setLang(id, lang) {
    const s = largeFiles.get(id);
    if (!s) return;
    largeFiles.setLang(id, lang);
    if (activeId !== id || s.status !== "ready" || !s.window) return;
    if (s.window.windowStart === 0) {
      view.dispatch({
        effects: setLargeHighlightConfig.of({ lang: s.lang, startLexState: 0 }),
        annotations: windowSwapAnnotation.of(true),
      });
    } else {
      void slideCenteredOn(id, s.cursorUtf16);
    }
  }

  // ---- Activation / Deactivation --------------------------------------------

  /** @param {string} id */
  function activate(id) {
    const s = largeFiles.get(id);
    if (!s) {
      deactivate();
      return false;
    }
    activeId = id;
    host.classList.add("large-active");
    if (panelMode !== "none") {
      panelMode = "none";
      panelEl.hidden = true;
    }
    if (s.status !== "ready") {
      barEl.hidden = true;
      scrollTrackEl.hidden = true;
      renderLoading(s);
      // Put an empty read-only state behind the loading overlay so no previous
      // document leaks if an overlay fades or a command inspects view.state.
      view.setState(
        EditorState.create({
          doc: "",
          extensions: [
            EditorView.editable.of(false),
            EditorState.readOnly.of(true),
            marianaTheme,
          ],
        })
      );
      editorEvents.dispatchEvent(new CustomEvent("update"));
      return true;
    }

    renderLoading(s);
    view.setState(buildWindowState(s));
    requestAnimationFrame(() => {
      if (activeId !== id) return;
      view.scrollDOM.scrollTop = s.scrollTop;
      updateScrollbar(s);
      applyWindowHighlights(s);
    });
    renderBar(s);
    editorEvents.dispatchEvent(new CustomEvent("update"));
    if (!phoneListOpen() && !s.readOnly && !s.formatting) view.focus();
    return true;
  }

  function deactivate() {
    if (activeId) {
      const prev = largeFiles.get(activeId);
      if (prev && prev.status === "ready") {
        prev.scrollTop = view.scrollDOM.scrollTop;
      }
    }
    activeId = null;
    host.classList.remove("large-active");
    loadingEl.hidden = true;
    barEl.hidden = true;
    panelEl.hidden = true;
    scrollTrackEl.hidden = true;
    scrollTipEl.hidden = true;
    panelMode = "none";
  }

  // Follow live progress, readiness, errors, and conflicts from the session manager.
  largeFiles.events.addEventListener("progress", (event) => {
    const { id, session } = /** @type {CustomEvent} */ (event).detail;
    if (id === activeId) {
      renderLoading(session);
      editorEvents.dispatchEvent(new CustomEvent("update"));
    }
  });

  // Intercept Ctrl+F / Ctrl+H / Ctrl+G anywhere in the window while a ready
  // large file is active (including read-only mode or when focus sits in the
  // top bar), so the browser's own find box never hijacks large-file search.
  window.addEventListener("keydown", (event) => {
    if (!activeId || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    const s = currentSession();
    if (!s || s.status !== "ready") return;
    if (event.code === "KeyF") {
      event.preventDefault();
      openFind(false);
    } else if (event.code === "KeyH") {
      event.preventDefault();
      openFind(true);
    } else if (event.code === "KeyG") {
      event.preventDefault();
      openJump();
    }
  });

  largeFiles.events.addEventListener("ready", (event) => {
    const { id } = /** @type {CustomEvent} */ (event).detail;
    if (id === activeId && id === store.activeId) {
      activate(id);
    }
  });

  largeFiles.events.addEventListener("error", (event) => {
    const { id, session } = /** @type {CustomEvent} */ (event).detail;
    if (id === activeId) renderLoading(session);
  });

  largeFiles.events.addEventListener("conflict", (event) => {
    const { id, session } = /** @type {CustomEvent} */ (event).detail;
    if (id === activeId) renderBar(session);
  });

  largeFiles.events.addEventListener("save-state", (event) => {
    const { id, status } = /** @type {CustomEvent} */ (event).detail;
    if (id === store.activeId) {
      store.emitLargeSave?.(id, status);
    }
    if (id === activeId) {
      const s = largeFiles.get(id);
      if (s) renderBar(s);
    }
  });

  // ResizeObserver on host and view.dom (not scrollTrackEl itself, avoiding
  // self-resize loops when scrollTrackEl.style.top adjusts to panels or
  // #note-media) keeps the virtual scrollbar track and thumb aligned.
  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        const s = currentSession();
        if (s && s.status === "ready") updateScrollbar(s);
      });
    });
    ro.observe(host);
    ro.observe(view.dom);
  }

  /**
   * Status-bar position data for the active large file, or null when a normal
   * small note is on screen. Computes exact global line and column in O(1)
   * without touching the full 55 MB file.
   */
  function getStatusInfo() {
    const s = currentSession();
    if (!s) return null;
    if (s.status === "loading") {
      const pct =
        s.totalBytes > 0
          ? Math.min(100, Math.round((s.loadedBytes / s.totalBytes) * 100))
          : 0;
      return {
        loading: true,
        text: `Loading ${s.name}… ${pct}% (${formatBytes(s.totalBytes)})`,
      };
    }
    if (s.formatting) {
      const total = s.formatTotalBytes || s.totalBytes;
      const pct =
        total > 0 ? Math.min(100, Math.round((s.formatDoneBytes / total) * 100)) : 0;
      return {
        loading: true,
        text: `Formatting ${s.name}… ${pct}% (${formatBytes(total)})`,
      };
    }
    if (s.status !== "ready" || !s.window) {
      return { loading: true, text: "" };
    }
    const win = s.window;
    const state = view.state;
    const main = state.selection.main;
    const localLineObj = state.doc.lineAt(Math.min(main.head, state.doc.length));
    const localLine = localLineObj.number;
    const localCol = main.head - localLineObj.from + 1;
    const line = win.startLine + localLine - 1;
    const column = localLine === 1 ? win.startCol + localCol - 1 : localCol;

    let selected;
    if (!main.empty) {
      const startL = state.doc.lineAt(Math.min(main.from, state.doc.length)).number;
      const endL = state.doc.lineAt(Math.min(main.to, state.doc.length)).number;
      selected = { lines: endL - startL + 1, chars: main.to - main.from };
    }

    return {
      loading: false,
      line,
      column,
      totalLines: s.totalLines,
      totalBytes: s.totalBytes,
      readOnly: s.readOnly,
      selected,
    };
  }

  return {
    activate,
    deactivate,
    isActive: (/** @type {string} */ id) => activeId === id,
    activeId: () => activeId,
    getStatusInfo,
    openFind,
    openJump,
    closePanel,
    undo,
    redo,
    formatDocument,
    setLang,
    jumpToOffset,
    jumpToLine,
    saveSession,
    /** Adjust window size if word wrap toggles on a long-line file. */
    onWordWrapChanged() {
      const s = currentSession();
      if (!s || s.status !== "ready" || !s.window) return;
      const targetChars = windowCharsFor(s.window.isLongLine);
      if (Math.abs(s.window.text.length - targetChars) > 16 * 1024) {
        void slideCenteredOn(s.id, s.cursorUtf16);
      } else {
        updateScrollbar(s);
      }
    },
  };
}
