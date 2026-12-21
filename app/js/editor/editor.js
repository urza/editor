// CodeMirror 6 setup: explicit extension list, Mariana theme, Mariana
// highlight style. We assemble the extensions by hand instead of using
// `basicSetup` so the defaults can match Sublime Text 4 exactly.

import { Annotation, Compartment, EditorState, Prec } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  addCursorAbove,
  addCursorBelow,
  cursorMatchingBracket,
  defaultKeymap,
  deleteLine,
  history,
  historyKeymap,
  indentLess,
  insertTab,
  isolateHistory,
  selectMatchingBracket,
  toggleTabFocusMode,
} from "@codemirror/commands";
import { searchKeymap, selectSelectionMatches } from "@codemirror/search";
import {
  HighlightStyle,
  bracketMatching,
  ensureSyntaxTree,
  indentOnInput,
  indentRange,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { run } from "../commands/registry.js";
import { phoneListOpen } from "../ui/shell.js";
import { multipleCursors, selectAllOccurrences, splitSelectionIntoLines } from "./cursors.js";
import { twemoji } from "./emoji.js";
import { marks } from "./markdown.js";
import { noteSpellOff, relintAll, spellcheck } from "./spellcheck.js";
import { joinLines, lowerCase, upperCase } from "./transform.js";
import { formatText, isFormattableLang } from "./formatters.js";
import {
  JSON_PARSE_LIMIT,
  PLAIN_SIZE_LIMIT,
  detectFromName,
  docHasGiantNonBlankBlock,
  extensionForLang,
  langCompartment,
  langForRecord,
  pasteDominates,
  shouldAutoPlain,
  sniff,
} from "./lang.js";
import { createLargeFileManager, isLargeDiskSize, isLargeText } from "./largefile.js";
import { mountLargeView } from "./largeview.js";

// "update" on every change of the text or the selection in a note, for the
// status bar's position and word count. An event and not a callback in each
// state: every state gets the same listener from baseExtensions, and the bar
// reads the view, which holds whichever state is on screen.
export const editorEvents = new EventTarget();
/** Marks programmatic `"replace"` dispatches so `onDocChanged` ignores external reload echoes. */
const replaceAnnotation = Annotation.define();

// Mariana palette (sublime-defaults.md part 2.3).
const BACKGROUND = "#303841";
const FOREGROUND = "#D8DEE9";
const CARET = "#F9AE58";
const SELECTION = "rgba(89, 102, 115, 0.7)";
const GUTTER_FG = "#647382"; // approximation: Mariana defines no gutter colors
const FIND_HIGHLIGHT = "#FAC761";
const FIND_HIGHLIGHT_FG = "#333333";

export const marianaTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: BACKGROUND,
      color: FOREGROUND,
      fontFamily:
        'Consolas, Menlo, "DejaVu Sans Mono", "Cascadia Mono", monospace',
      // CSS variables, not a literal: ui/textsize.js sets the size of every
      // note by writing --editor-font-size on :root, and ui/zoom.js scales
      // the open note alone by writing --note-zoom on the editor host. Baking
      // a number in here would make every size change a theme reconfigure.
      fontSize: "calc(var(--editor-font-size, 14px) * var(--note-zoom, 1))",
      height: "100%",
    },
    ".cm-content": {
      caretColor: CARET,
      // Sublime's line_padding_top/bottom are 0, so no extra leading here.
      padding: "0",
    },
    ".cm-scroller": {
      fontFamily: "inherit",
      lineHeight: "1.4",
    },
    // drawSelection() paints the caret as a border on .cm-cursor.
    // caret_extra_width is 1 in Sublime, hence 1px.
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: CARET,
      borderLeftWidth: "1px",
    },
    "&.cm-focused .cm-cursor": { borderLeftColor: CARET },
    // Sublime's caret_style default is "solid", not blinking.
    ".cm-cursorLayer": { animation: "none" },
    // Markdown marks that editor/markdown.js classes rather than tags (its
    // header says why). Same Sublime colours as the tag rules below: bullets
    // yellow, numbers green, heading hashes orange with level one red.
    ".cm-md-bullet": { color: "#F9AE58" },
    ".cm-md-number": { color: "#99C794" },
    ".cm-md-heading": { color: "#F97B58" },
    ".cm-md-heading1": { color: "#EC5F66" },
    // Table filler: the dashes it adds to a short delimiter cell must look
    // like the pipes next to them.
    ".cm-table-fill": { color: GUTTER_FG },

    // drawSelection() paints the selection as its own layer and hides the
    // native ::selection with !important, so only .cm-selectionBackground
    // matters here. The focused selector must spell out this full child path:
    // CodeMirror's base dark theme uses exactly that path, and any shorter
    // selector loses to it on specificity, which left the built-in #233 teal
    // visible instead of Mariana's selection (user report, 2026-09-02).
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
      { backgroundColor: SELECTION },

    ".cm-gutters": {
      backgroundColor: BACKGROUND,
      color: GUTTER_FG,
      border: "none",
      // Sublime's `margin` default is 4px between gutter and text.
      paddingRight: "4px",
    },
    // highlight_gutter is true in Sublime while highlight_line is false, so the
    // active row is marked in the gutter only, by brightening the number.
    ".cm-activeLineGutter": {
      backgroundColor: "transparent",
      color: FOREGROUND,
    },

    ".cm-searchMatch": {
      backgroundColor: FIND_HIGHLIGHT,
      color: FIND_HIGHLIGHT_FG,
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: FIND_HIGHLIGHT,
      color: FIND_HIGHLIGHT_FG,
    },
    // No .cm-selectionMatch rule and no highlightSelectionMatches() extension:
    // Mariana has no selection-match color, so the feature stays off.

    ".cm-panels": { backgroundColor: "#2E3238", color: "#D9D9D9" },
    ".cm-panels input, .cm-panels button": {
      backgroundColor: "#22262A",
      color: "#D9D9D9",
      border: "1px solid #647382",
    },
    ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": {
      // brackets_options in Mariana is `underline`, not a background fill.
      backgroundColor: "transparent",
      color: CARET,
      textDecoration: "underline",
    },
  },
  { dark: true }
);

export const marianaHighlight = HighlightStyle.define([
  { tag: tags.comment, color: "#A6ACB9" },
  { tag: tags.string, color: "#99C794" },
  { tag: tags.number, color: "#F9AE58" },
  { tag: tags.keyword, color: "#C695C6" },
  { tag: tags.operator, color: "#F97B58" },
  { tag: tags.function(tags.variableName), color: "#6699CC" },
  { tag: tags.function(tags.definition(tags.variableName)), color: "#5FB4B4" },
  { tag: tags.definition(tags.propertyName), color: "#5FB4B4" },
  { tag: [tags.typeName, tags.className], color: "#F9AE58" },
  { tag: [tags.bool, tags.null], color: "#EC5F66", fontStyle: "italic" },
  { tag: tags.tagName, color: "#EC5F66" },
  { tag: tags.attributeName, color: "#C695C6" },
  // Sublime colors only the leading `#` marks and leaves heading text plain.
  // Bolding the whole heading is the documented PoC simplification.
  { tag: tags.heading, fontWeight: "bold" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strong, fontWeight: "bold" },
  { tag: [tags.link, tags.url], color: "#6699CC" },
  { tag: tags.monospace, backgroundColor: "#3E4852" },
  { tag: tags.quote, color: "#99C794" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.invalid, color: "#F7F7F7", backgroundColor: "#EC5F66" },
  // Markdown marks, split by editor/markdown.js so each can take the colour
  // Sublime's Markdown scopes give it (sublime-defaults.md 2.6): quotes,
  // rules and task boxes yellow, emphasis punctuation purple. The bullet,
  // number and heading marks are classes in marianaTheme above, for the
  // reason in that module's header. Tables have no Sublime scope; their
  // pipes take the gutter grey so the cells stand out.
  { tag: [marks.quote, marks.task, tags.contentSeparator], color: "#F9AE58" },
  { tag: marks.emphasis, color: "#C695C6" },
  { tag: marks.table, color: GUTTER_FG },
]);

/**
 * Visual Studio's Ctrl+K, Ctrl+D (user request, 2026-10-17): format code
 * modes (JSON, JS/TS/JSX/TSX, HTML, CSS, C#) with built-in token formatters
 * using "\t" indentation so minified single-line files break onto lines too.
 * Markdown and plain text fall back to CodeMirror's indentRange (a no-op on
 * prose).
 * @param {EditorView} view
 * @param {string} [lang]
 */
function runFormatOnView(view, lang) {
  if (view.state.readOnly) return false;
  if (lang && isFormattableLang(lang)) {
    const text = view.state.doc.toString();
    const formatted = formatText(lang, text);
    if (formatted === text) return true;
    const head = view.state.selection.main.head;
    const nextHead =
      text.length > 0
        ? Math.min(formatted.length, Math.round((head / text.length) * formatted.length))
        : 0;
    view.dispatch({
      changes: { from: 0, to: text.length, insert: formatted },
      selection: { anchor: nextHead },
      userEvent: "input.format",
      scrollIntoView: true,
    });
    return true;
  }
  const end = view.state.doc.length;
  // The parser stops a little past the viewport, and indentRange skips every
  // line the tree does not reach. Parse to the end first; the empty dispatch
  // then moves that tree into the state, where indentRange reads it.
  ensureSyntaxTree(view.state, end, 5000);
  view.dispatch({});
  const changes = indentRange(view.state, 0, end);
  if (!changes.empty) view.dispatch({ changes, userEvent: "indent" });
  return true;
}

/**
 * Word wrap, one value for the window. ui/wordwrap.js owns the setting and
 * applies it through the controller's setWordWrap below. A module flag and
 * not a parameter, because a state built later (a parked buffer on its first
 * activation) must take the current value without every caller threading it
 * through. Like langCompartment, one Compartment for the whole app is right.
 */
let wordWrap = true;
const wrapCompartment = new Compartment();
const wrapExtension = () => (wordWrap ? EditorView.lineWrapping : []);

/**
 * Stop at the first non-whitespace character instead of flattening `doc.toString()`.
 * @param {import("@codemirror/state").Text} doc
 */
function isBlankDoc(doc) {
  if (doc.length === 0) return true;
  const iter = doc.iterLines();
  while (!iter.next().done) {
    if (/\S/.test(iter.value)) return false;
  }
  return true;
}

/**
 * @param {string} lang Language id for the whole document (editor/lang.js).
 * @param {(content: any) => void} [onDocChanged]
 * @param {(doc: import("@codemirror/state").Text) => void} [onDominantPaste] Called after a paste
 *   large enough to redefine what the buffer is. See pasteDominates.
 * @param {() => readonly string[] | undefined} [spellOff] See createEditorState.
 * @param {() => void} [onLeaveLine1] Fires when the main cursor leaves line 1.
 * @param {(doc: import("@codemirror/state").Text) => string} [getFormatLang]
 */
function baseExtensions(lang, onDocChanged, onDominantPaste, spellOff, onLeaveLine1, getFormatLang) {
  return [
    // The spellcheck languages of this note (spellcheck.js). Absent for a
    // state that belongs to no note: both languages are then on.
    ...(spellOff ? [noteSpellOff.of(spellOff)] : []),
    lineNumbers(),
    highlightActiveLineGutter(),
    // highlightActiveLine() is deliberately absent: Sublime's `highlight_line`
    // default is false, so the current line body carries no background.
    history(),
    drawSelection(),
    // Several carets at once, Sublime's way: Ctrl+click adds one, a middle
    // or Alt drag selects a column (editor/cursors.js). drawSelection() above
    // is what paints them; the native selection can show only one.
    multipleCursors(),
    indentOnInput(),
    bracketMatching(),
    wrapCompartment.of(wrapExtension()),
    // Sublime indents with a real tab (translate_tabs_to_spaces is false).
    // CodeMirror's default unit is two spaces, which would make Tab on a
    // selection indent by spaces while Tab at a caret inserts "\t".
    indentUnit.of("\t"),
    keymap.of([
      // CodeMirror leaves Tab unbound on purpose, so the browser moved focus
      // out of the editor (user report, 2026-10-16). Bound as in Sublime: a
      // tab at the caret, indent or unindent the lines of a selection.
      { key: "Tab", run: insertTab, shift: indentLess },
      // Sublime's Ctrl+M: jump to the matching bracket, Shift selects up to
      // it. CodeMirror gives the same key to toggleTabFocusMode, which the
      // filter below drops: the keyboard way out of the editor is Ctrl+0
      // (sidebar.focus, ui/sidebar.js), and a mode that silently turns Tab
      // into "move focus" would look like the old Tab bug coming back.
      { key: "Ctrl-m", run: cursorMatchingBracket, shift: selectMatchingBracket },
      {
        key: "Mod-k Mod-d",
        run: (view) => runFormatOnView(view, getFormatLang ? getFormatLang(view.state.doc) : lang),
      },
      // Add diacritics (.work/mixed-spellcheck/plan.md). Two different
      // letters on purpose: the second command sends text to a model, and a
      // slip of the Shift key must not start it. Not Mod-k Mod-h: on a Mac
      // that is Cmd+H, and macOS hides the app before the page sees the key.
      { key: "Mod-k Mod-a", run: () => (run("diacritics.local"), true) },
      { key: "Mod-k Mod-g", run: () => (run("diacritics.model"), true) },
      // Sublime's case chords and its Ctrl+J. The desktop shell's Edit menu
      // reaches the same commands by id (editor/transform.js); the keys
      // live here alone, where they act only while the editor has focus.
      { key: "Mod-k Mod-u", run: upperCase },
      { key: "Mod-k Mod-l", run: lowerCase },
      { key: "Mod-j", run: joinLines },
      // Ctrl+L deletes the line, next to CodeMirror's Ctrl+Shift+K: the
      // user's hand knows it from Visual Studio (2026-10-25). Windows and
      // Linux only; on a Mac CodeMirror has Ctrl+L for "select line", and
      // the habit is a Windows one. A browser tab keeps the key for its
      // address bar; the desktop app and the installed PWA let it through.
      { win: "Ctrl-l", linux: "Ctrl-l", run: deleteLine },
      // Sublime's cursor keys (editor/cursors.js). Ctrl+D (add the next
      // occurrence) and Escape (back to one) come with the CodeMirror
      // keymaps below. Ctrl+K, Ctrl+D is the reindent above, not Sublime's
      // "skip this occurrence". The Mac keys are Sublime's Mac keys.
      { key: "Alt-F3", mac: "Ctrl-Cmd-g", run: selectAllOccurrences },
      { key: "Mod-Shift-l", run: splitSelectionIntoLines },
      { key: "Ctrl-Alt-ArrowUp", mac: "Ctrl-Shift-ArrowUp", run: addCursorAbove },
      { key: "Ctrl-Alt-ArrowDown", mac: "Ctrl-Shift-ArrowDown", run: addCursorBelow },
      ...defaultKeymap.filter((binding) => binding.run !== toggleTabFocusMode),
      ...historyKeymap,
      // CodeMirror puts "select all matches" on Ctrl+Shift+L. Sublime gives
      // that key to the split above and has Alt+F3 for the matches, so the
      // CodeMirror binding goes, or a selection on one line (which the split
      // leaves alone) would fall through to it and select every match.
      ...searchKeymap.filter((binding) => binding.run !== selectSelectionMatches),
    ]),
    // A bare Escape arms CodeMirror's tab-focus mode: a Tab in the next two
    // seconds moves focus out of the editor. The user does not want that
    // (2026-10-17). Lowest precedence, so every Escape binding (close find,
    // drop extra cursors) still runs first, and claiming the key here skips
    // only the built-in handler that arms the mode.
    Prec.lowest(
      EditorView.domEventHandlers({ keydown: (event) => event.key === "Escape" })
    ),
    // The document language, in a compartment so "set syntax" and a paste can
    // swap it with one dispatch instead of rebuilding the state and losing the
    // undo history (architecture.md §9).
    langCompartment.of(extensionForLang(lang)),
    // Color emoji as vendored SVGs. A view decoration only: the document text
    // keeps the original characters (architecture.md §10).
    twemoji(),
    // Harper spellcheck (architecture.md §11). The wasm engine loads on the
    // first lint pass, so this costs nothing until the user types.
    spellcheck(),
    syntaxHighlighting(marianaHighlight),
    marianaTheme,
    EditorView.updateListener.of((update) => {
      if (
        update.docChanged &&
        onDocChanged &&
        !update.transactions.some((tr) => tr.annotation(replaceAnnotation))
      ) {
        // Hand CodeMirror's O(1) immutable Text rope to the store instead of
        // calling doc.toString() on every keystroke; the store materializes a
        // flat string lazily when the 300 ms save debounce fires.
        onDocChanged(update.state.doc);
      }
      if (update.docChanged || update.selectionSet) {
        editorEvents.dispatchEvent(new CustomEvent("update", { detail: { docChanged: update.docChanged } }));
        if (onLeaveLine1 && !update.transactions.some((tr) => tr.annotation(replaceAnnotation))) {
          const prevLine = update.startState.doc.lineAt(update.startState.selection.main.head).number;
          const headLine = update.state.doc.lineAt(update.state.selection.main.head).number;
          if (prevLine === 1 && headLine > 1) onLeaveLine1();
        }
      }
    }),
    // Language re-detection after a paste, and only after a paste: sniffing on
    // every keystroke would recolor a note the moment its first line happens
    // to parse as JSON (architecture.md §9).
    EditorView.updateListener.of((update) => {
      if (!onDominantPaste || !update.docChanged) return;
      let inserted = 0;
      let pasted = false;
      for (const transaction of update.transactions) {
        // The user event CodeMirror's own paste handler annotates. Programmatic
        // dispatches carry no such annotation, so a reload from disk or an
        // applied spelling fix can never trigger detection.
        if (!transaction.isUserEvent("input.paste")) continue;
        pasted = true;
        transaction.changes.iterChanges((_fa, _ta, _fb, _tb, text) => {
          inserted += text.length;
        });
      }
      if (!pasted) return;
      const before = update.startState.doc;
      const blankBefore = isBlankDoc(before);
      if (!pasteDominates(inserted, update.state.doc.length, blankBefore)) return;
      onDominantPaste(update.state.doc);
    }),
  ];
}

/**
 * @param {string} content
 * @param {string} lang Language id (editor/lang.js).
 * @param {(content: string) => void} [onDocChanged]
 * @param {(content: string) => void} [onDominantPaste]
 * @param {() => readonly string[] | undefined} [spellOff] Reads the note's
 *   switched-off spellcheck languages when a pass runs.
 * @param {() => void} [onLeaveLine1]
 * @param {(doc: import("@codemirror/state").Text) => string} [getFormatLang]
 */
export function createEditorState(content, lang, onDocChanged, onDominantPaste, spellOff, onLeaveLine1, getFormatLang) {
  return EditorState.create({
    doc: content || "",
    extensions: baseExtensions(lang, onDocChanged, onDominantPaste, spellOff, onLeaveLine1, getFormatLang),
  });
}

const LOCKED_TEXT = "🔒 Locked. Click to unlock with your passphrase.";
// A note behind this device's PIN (architecture.md §27).
const PIN_TEXT = "🔒 Locked note. Click to type the PIN.";
const FOREIGN_TEXT =
  "🔒 This device has no key for this note. The device that made it can encrypt it for all devices.";
/** @type {Record<string, string>} UnavailableError reasons (model/docs.js), as the placeholder says them. */
const UNAVAILABLE_TEXT = {
  permission: "permission needed",
  missing: "file missing",
  error: "read failed",
};

/**
 * What a document shows while its text is out of reach: an encrypted one
 * locked or still decoding (architecture.md §5), a file-backed one still
 * reading or unreadable (§23).
 *
 * It carries no update listener and no history on purpose. This state is not
 * the document, so nothing typed into it may ever reach the store, and nothing
 * here may ever be parked in the state cache.
 */
export function createLockedState(text = LOCKED_TEXT) {
  return EditorState.create({
    doc: text,
    extensions: [
      // Styled as a notice, not as a document: app.css dims .cm-locked.
      EditorView.editorAttributes.of({ class: "cm-locked" }),
      EditorView.editable.of(false),
      EditorState.readOnly.of(true),
      EditorView.lineWrapping,
      syntaxHighlighting(marianaHighlight),
      marianaTheme,
    ],
  });
}

/**
 * A place in a document, as search in files hands it over (architecture.md
 * §16). Snapshot coordinates: the text may have moved since the search ran.
 * @typedef {{id: string, line: number, col: number, len: number}} Reveal
 */

/**
 * Editor controller. One view, many states: buffer switching is
 * view.setState(state), which keeps per-buffer undo history alive without a
 * second DOM tree. States are built lazily on first activation.
 * The controller only listens to store events; its one write back into the
 * store is updateContent, the editor's legitimate output.
 *
 * @returns {{view: EditorView, states: Map<string, EditorState>,
 *            reveal: (id: string, at: {line: number, col: number, len: number}) => void,
 *            setWordWrap: (on: boolean) => void}}
 */
export function mountEditor(host, store) {
  const view = new EditorView({ parent: host });
  const states = new Map(); // id -> EditorState
  const largeFiles = createLargeFileManager();

  /** @param {string} id Re-stream an open large disk file after an external change. */
  function reloadLargeDisk(id) {
    const record = store.get(id);
    if (!record || !record.file) return;
    void store.statFile(id).then(
      (stat) => {
        largeFiles.openDiskFile({
          id,
          name: stat.name,
          handle: stat.handle,
          size: stat.size,
          mtime: stat.mtime,
        });
        if (id === store.activeId) largeView.activate(id);
      },
      (err) => console.log("[vrtti] largefile reload stat failed", id, err)
    );
  }

  // Large-file CSS rules (`#editor-host.large-active`) target #editor-host
  // even when CodeMirror mounts inside #editor-pane alongside #note-media.
  const overlayHost =
    /** @type {HTMLElement | null} */ (host.closest("#editor-host")) ?? host;
  const largeView = mountLargeView({
    host: overlayHost,
    view,
    store,
    largeFiles,
    editorEvents,
    marianaTheme,
    wrapCompartment,
    wrapExtension,
    onBeforeSaveMemory: (id, text) => store.saveLargeMemory(id, text),
    onReloadDisk: reloadLargeDisk,
  });

  store.setLargeFileHooks?.({
    shouldStreamFile: (size) => isLargeDiskSize(size),
    startOpen: (opts) => largeFiles.openDiskFile(opts),
    startOpenBlob: (opts) => largeFiles.openBlob(opts),
    has: (id) => largeFiles.has(id),
    isDirty: (id) => Boolean(largeFiles.get(id)?.dirty),
    save: (id) => largeView.saveSession(id),
    reload: reloadLargeDisk,
    markConflict: (id) => {
      const s = largeFiles.get(id);
      if (!s) return;
      s.externalConflict = true;
      largeFiles.events.dispatchEvent(new CustomEvent("conflict", { detail: { id, session: s } }));
    },
    allIds: () => largeFiles.all().map((s) => s.id),
  });
  // id -> scroll snapshot effect, parked next to the state. A state carries no
  // scroll position: setState() swaps the document inside the one scroller,
  // and the scroller keeps whatever offset the previous buffer left it at. So
  // without this, scrolling down in one document scrolled the next one too.
  // The snapshot is kept, not consumed, on restore: a decode puts the buffer
  // up twice (placeholder, then document) and the lock/unlock round trip
  // rebuilds the state from the same text, and the scroll belongs to each.
  /** @type {Map<string, import("@codemirror/state").StateEffect<unknown>>} */
  const scrolls = new Map();

  /**
   * Put the scroller where this buffer left it, or at the top of a buffer
   * that was never on screen. Only for a document state: the effect's
   * position is clipped to the document, so on the placeholder it would
   * scroll to the end of "Locked." and the next decode would redo it anyway.
   * @param {string} id
   */
  function restoreScroll(id) {
    // Both branches scroll through an effect, never by writing scrollTop.
    // CodeMirror's focus observer treats a scroller at 0 as "the browser
    // reset the scroll on focus" and puts its last offset back. A sidebar
    // click takes focus from the editor, so a direct write to 0 followed by
    // view.focus() came back at the previous buffer's offset.
    const snapshot = scrolls.get(id) ?? EditorView.scrollIntoView(0, { y: "start", x: "start" });
    view.dispatch({ effects: snapshot });
  }

  /**
   * Buffers currently running under an automatic size/leaf `"plain"` fallback
   * (without persisting `lang = "plain"` to the record). A manual syntax choice
   * (`langSource === "user"`) clears the entry and wins.
   * @type {Set<string>}
   */
  const autoPlainIds = new Set();

  /** @param {string} id */
  function notifyPlainIfActive(id) {
    if (autoPlainIds.has(id) && id === store.activeId) {
      queueMicrotask(() => {
        if (autoPlainIds.has(id) && id === store.activeId) {
          editorEvents.dispatchEvent(new CustomEvent("plain-fallback", { detail: { id } }));
        }
      });
    }
  }

  /**
   * Reconfigure `langCompartment` on the active view or a parked `EditorState`.
   * @param {string} id
   * @param {string} lang
   */
  function reconfigureBufferLang(id, lang) {
    const effects = langCompartment.reconfigure(extensionForLang(lang));
    if (id === store.activeId) {
      view.dispatch({ effects });
      return;
    }
    const state = states.get(id);
    if (state) states.set(id, state.update({ effects }).state);
  }

  /**
   * A paste that redefines the buffer re-runs detection. The id is captured
   * per state, not read from store.activeId: one state belongs to exactly one
   * buffer for its whole life, so the capture cannot go stale, while
   * store.activeId is momentarily the *next* buffer during a switch.
   * @param {string} id @param {import("@codemirror/state").Text} doc
   */
  function detectAfterPaste(id, doc) {
    const record = store.get(id);
    // A file-backed buffer is named by its extension and stays that way,
    // unless a giant pasted dump forces a temporary `"plain"` fallback.
    if (!record || record.langSource === "user") return;
    if (record.kind === "file") {
      const fileLang = langForRecord(record);
      const fallback =
        fileLang !== "plain" &&
        (fileLang !== "markdown"
          ? doc.length > PLAIN_SIZE_LIMIT
          : docHasGiantNonBlankBlock(doc));
      if (fallback) {
        if (!autoPlainIds.has(id)) {
          autoPlainIds.add(id);
          reconfigureBufferLang(id, "plain");
        }
        notifyPlainIfActive(id);
      } else if (autoPlainIds.delete(id)) {
        reconfigureBufferLang(id, fileLang);
      }
      return;
    }
    const sample = doc.sliceString(0, JSON_PARSE_LIMIT + 4096);
    const detected = sniff(sample, doc.length);
    const fallback =
      detected !== "plain" &&
      (detected !== "markdown"
        ? doc.length > PLAIN_SIZE_LIMIT
        : docHasGiantNonBlankBlock(doc));
    if (fallback) {
      autoPlainIds.add(id);
      reconfigureBufferLang(id, "plain");
      notifyPlainIfActive(id);
      return;
    }
    const wasAutoPlain = autoPlainIds.delete(id);
    const prevLang = record.lang;
    // "auto" here: the store drops it when the user has set the syntax by hand.
    store.setLang(id, detected, "auto");
    // `autoPlainIds` switched the compartment to `"plain"` without mutating
    // `record.lang`. When `detected` matches the stored language, `setLang` is a
    // no-op and emits no `"lang"` event, so restore the compartment directly.
    if (wasAutoPlain && store.get(id)?.lang === prevLang) {
      reconfigureBufferLang(id, prevLang || detected);
    }
  }

  // The buffer whose state is on screen as the locked placeholder, or null.
  // Tracked because a placeholder must never be treated as a document: it is
  // not parked into `states` and it is what the unlock event looks for.
  /** @type {string | null} */
  let placeholderId = null;
  // The buffer a decode is running for, or null. It stops the two retry paths
  // after an unlock (this module's own, and the store's "unlock" event) from
  // starting a second decode of the same document.
  /** @type {string | null} */
  let decodingId = null;
  // Settles after an in-flight decode/file-read swaps its state onto `view`, so
  // commands that activate a buffer can await readiness without starting a
  // second concurrent `store.textOf()` read.
  /** @type {Promise<void>} */
  let decodingDone = Promise.resolve();
  // Bumped on every lock. A decode that was already in flight when the user
  // locked must not cache the plaintext state it is about to resolve with.
  let generation = 0;
  // One unlock prompt per activation. Without it a cancelled prompt could be
  // re-opened by the next event, which is a dialog loop.
  let asking = false;
  // The reveal waiting for a buffer's real state, or null (architecture.md
  // §16). An encrypted buffer goes up as the locked placeholder first and its
  // text arrives after the decode, so a reveal asked for now would select
  // inside the word "Locked." instead of the document.
  /** @type {Reveal | null} */
  let pendingReveal = null;

  /**
   * Resolve the true language for formatting buffer `id`, ignoring any
   * temporary `autoPlainIds` parser fallback so a 2 MB `.json` file still
   * formats as JSON.
   * @param {string} id
   * @param {import("@codemirror/state").Text} doc
   */
  function formatLangFor(id, doc) {
    const record = store.get(id);
    if (record?.lang && record.langSource === "user") return record.lang;
    if (record?.file?.name) return detectFromName(record.file.name);
    if (record?.lang && isFormattableLang(record.lang)) return record.lang;
    return sniff(doc.sliceString(0, JSON_PARSE_LIMIT + 4096), doc.length);
  }

  /** @param {string} id @param {string} text */
  function realState(id, text) {
    const record = store.get(id);
    // Detection at open lives here, not in the store: the record keeps a
    // language only once something decided one (a paste, a file name, the
    // user). Sniffing an old record on open costs one JSON.parse and writes
    // nothing, so loading a hundred buffers stays read-only.
    //
    // The copy with the decoded text is for encrypted docs: sniffing
    // record.content would sniff ciphertext and always land on the default.
    const forLang = record && record.enc ? { ...record, content: text } : record;
    let lang = langForRecord(forLang);
    if (record?.langSource !== "user" && shouldAutoPlain(lang, text)) {
      lang = "plain";
      autoPlainIds.add(id);
    } else {
      autoPlainIds.delete(id);
    }
    return createEditorState(
      text,
      lang,
      (content) => store.updateContent(id, content),
      (doc) => detectAfterPaste(id, doc),
      // Read by id, as detectAfterPaste does, never through store.activeId.
      () => store.get(id)?.spellOff,
      () => store.notifyLine1Exit?.(id),
      (doc) => formatLangFor(id, doc)
    );
  }

  /**
   * Ask for the passphrase, once, and put the document up when it arrives.
   * A cancelled prompt leaves the placeholder standing; the user gets another
   * prompt the next time they open the document, and never a loop.
   * @param {string} id
   */
  function askUnlock(id) {
    if (asking) return;
    asking = true;
    Promise.resolve(run("crypto.unlock"))
      .catch(() => false)
      .then((ok) => {
        asking = false;
        // The store's "unlock" event usually got here first; reactivate()
        // then finds the decode already running and does nothing.
        if (ok && id === store.activeId) reactivate(id);
      });
  }

  /**
   * The PIN pad, once per activation, like the unlock prompt above.
   * @param {string} id
   */
  function askPin(id) {
    if (asking) return;
    asking = true;
    Promise.resolve(run("pin.unlock"))
      .catch(() => false)
      .then((ok) => {
        asking = false;
        if (ok && id === store.activeId) reactivate(id);
      });
  }

  /** @param {string} id Put a buffer on screen, placeholder or document. */
  function reactivate(id) {
    if (decodingId === id) return;
    if (largeFiles.has(id)) {
      placeholderId = null;
      largeView.activate(id);
      return;
    }
    const next = stateFor(id);
    if (next) view.setState(next);
  }

  /**
   * Decide how to load an unread plain disk file: stat first so files above the
   * large-file threshold stream with a progress bar into Rust/Worker instead of
   * reading 55+ MB whole through `store.textOf()`.
   * @param {string} id
   * @param {any} record
   */
  function startFileOpen(id, record) {
    placeholderId = id;
    decodingId = id;
    const gen = generation;
    decodingDone = store.statFile(id).then(
      async (stat) => {
        if (gen !== generation) {
          if (decodingId === id) decodingId = null;
          return;
        }
        if (isLargeDiskSize(stat.size)) {
          if (decodingId === id) decodingId = null;
          largeFiles.openDiskFile({
            id,
            name: stat.name,
            handle: stat.handle,
            size: stat.size,
            mtime: stat.mtime,
          });
          if (id === store.activeId) {
            placeholderId = null;
            largeView.activate(id);
          }
          return;
        }
        const decoded = await store.textOf(id);
        if (decodingId === id) decodingId = null;
        if (gen !== generation) return;
        if (isLargeText(decoded)) {
          largeFiles.openMemoryText({
            id,
            name: stat.name,
            text: decoded,
            handle: stat.handle,
            mtime: stat.mtime,
          });
          if (id === store.activeId) {
            placeholderId = null;
            largeView.activate(id);
          }
          return;
        }
        const state = realState(id, decoded);
        states.set(id, state);
        if (id !== store.activeId || placeholderId !== id) return;
        placeholderId = null;
        view.setState(state);
        editorEvents.dispatchEvent(new CustomEvent("update"));
        restoreScroll(id);
        notifyPlainIfActive(id);
        if (!phoneListOpen()) view.focus();
        runPendingReveal(id);
      },
      (err) => {
        if (decodingId === id) decodingId = null;
        if (err && err.name === "UnavailableError") {
          if (id === store.activeId && placeholderId === id) {
            const name = record?.file ? record.file.name : id;
            const why = UNAVAILABLE_TEXT[err.reason] ?? UNAVAILABLE_TEXT.error;
            view.setState(createLockedState("File not available: " + name + " (" + why + ")"));
          }
          return;
        }
        console.log("[vrtti] file open failed", id, err);
      }
    );
    return createLockedState("");
  }

  function stateFor(id) {
    // Before the cache: a state kept from before the PIN locked again must
    // not show the text (the lock event drops it too, this is the guard).
    if (store.isPinLocked(id)) {
      largeView.deactivate();
      placeholderId = id;
      // Keep the locked placeholder quiet behind the phone note list (cold
      // start onto the list, or swipe-closing the active note); tapping the
      // row closes the list first and re-activates it with the PIN pad.
      if (!phoneListOpen()) askPin(id);
      return createLockedState(PIN_TEXT);
    }
    if (largeFiles.has(id)) {
      placeholderId = null;
      largeView.activate(id);
      return null;
    }
    const cached = states.get(id);
    if (cached) {
      largeView.deactivate();
      placeholderId = null;
      return cached;
    }
    const record = store.get(id);
    // Unread plain disk file: stat first so large files stream with progress.
    if (
      record?.kind === "file" &&
      record.file &&
      typeof record.content !== "string" &&
      !record.enc &&
      !/\.age$/i.test(record.file.name) &&
      typeof store.statFile === "function"
    ) {
      largeView.deactivate();
      return startFileOpen(id, record);
    }

    const text = store.textOf(id);
    if (typeof text === "string") {
      if (isLargeText(text)) {
        placeholderId = null;
        largeFiles.openMemoryText({
          id,
          name: record?.title || record?.file?.name || "Large note",
          text,
          handle: store.handleForId?.(id) ?? null,
          mtime: record?.file?.mtime,
        });
        largeView.activate(id);
        return null;
      }
      largeView.deactivate();
      const state = realState(id, text);
      states.set(id, state);
      placeholderId = null;
      return state;
    }

    // A file read or a decode is running. The placeholder goes up now and the
    // real state swaps in when it lands, so the switch never blocks.
    largeView.deactivate();
    placeholderId = id;
    decodingId = id;
    const gen = generation;
    decodingDone = text.then(
      (decoded) => {
        if (decodingId === id) decodingId = null;
        if (gen !== generation) return; // locked while this decode ran
        if (isLargeText(decoded)) {
          largeFiles.openMemoryText({
            id,
            name: record?.title || record?.file?.name || "Large note",
            text: decoded,
            handle: store.handleForId?.(id) ?? null,
            mtime: record?.file?.mtime,
          });
          if (id === store.activeId && placeholderId === id) {
            placeholderId = null;
            largeView.activate(id);
          }
          return;
        }
        const state = realState(id, decoded);
        states.set(id, state);
        // Only if the user is still looking at this document: they may have
        // switched away while the decode ran.
        if (id !== store.activeId || placeholderId !== id) return;
        placeholderId = null;
        view.setState(state);
        // view.setState runs no CodeMirror update listener; notify the status
        // bar so position and readOnly-gated buttons repaint after the decode.
        editorEvents.dispatchEvent(new CustomEvent("update"));
        restoreScroll(id);
        notifyPlainIfActive(id);
        if (!phoneListOpen()) view.focus();
        // The document is finally up, so a search hit can be selected in it.
        runPendingReveal(id);
      },
      (err) => {
        if (decodingId === id) decodingId = null;
        // The file could not be read (§23): say which one and why, in the
        // placeholder frame. A reconnect or the file coming back sends the
        // store's "available" event, which reads again.
        if (err && err.name === "UnavailableError") {
          if (id === store.activeId && placeholderId === id) {
            const name = record?.file ? record.file.name : id;
            const why = UNAVAILABLE_TEXT[err.reason] ?? UNAVAILABLE_TEXT.error;
            view.setState(createLockedState("File not available: " + name + " (" + why + ")"));
          }
          return;
        }
        if (!err || err.name !== "LockedError") {
          console.log("[vrtti] decode failed", id, err);
          return;
        }
        // LockedError with the keyring already unlocked is the courier case
        // (§5): this device holds the ciphertext for another device and no
        // passphrase can open it. Asking would resolve true at once and
        // re-run this decode forever, freezing the tab. Say so and stop.
        if (store.isUnlocked) {
          if (id === store.activeId && placeholderId === id) {
            view.setState(createLockedState(FOREIGN_TEXT));
          }
          return;
        }
        if (!phoneListOpen()) askUnlock(id);
      }
    );
    // Blank while a plain file is read: "Locked." would be a false claim for
    // a doc that is not encrypted, and the read takes milliseconds.
    return record?.file && !record.enc ? createLockedState("") : createLockedState();
  }

  /**
   * Select the match and put it in the middle of the viewport.
   * @param {Reveal} at
   */
  function selectMatch(at) {
    const doc = view.state.doc;
    // Results are a snapshot (architecture.md §16): the document may be
    // shorter now than when it was searched, so the line is clamped instead
    // of letting doc.line() throw on a row the user can still click.
    const line = doc.line(Math.min(Math.max(at.line, 1), doc.lines));
    const anchor = line.from + Math.min(at.col, line.length);
    const head = Math.min(anchor + at.len, line.to);
    view.dispatch({
      selection: { anchor, head },
      effects: EditorView.scrollIntoView(anchor, { y: "center" }),
    });
    view.focus();
  }

  /**
   * Show a match. Waits when the view does not hold this buffer's text yet.
   * @param {string} id @param {{line: number, col: number, len: number}} at
   */
  function reveal(id, at) {
    if (largeFiles.has(id) && id === store.activeId) {
      pendingReveal = null;
      void largeView.jumpToLine(at.line);
      return;
    }
    if (id === store.activeId && placeholderId !== id) {
      pendingReveal = null;
      selectMatch({ id, ...at });
      return;
    }
    // One pending reveal at a time: a second hit clicked while the first
    // document is still decoding replaces it, it does not queue behind it.
    pendingReveal = { id, ...at };
  }

  /** @param {string} id The state that just went on screen. */
  function runPendingReveal(id) {
    if (!pendingReveal) return;
    // Still the placeholder of the very buffer that is waited for: the decode
    // will call again with the document.
    if (pendingReveal.id === id && placeholderId === id) return;
    const at = pendingReveal;
    pendingReveal = null;
    // A reveal for a buffer the user has switched away from is dropped, never
    // applied to whatever is on screen now.
    if (at.id === id) selectMatch(at);
  }

  store.events.addEventListener("active", (event) => {
    const { id, previousId } = /** @type {CustomEvent} */ (event).detail;
    if (previousId === id) {
      // The buffer on screen was clicked again. A locked placeholder gets its
      // unlock prompt back after a cancel; a live document still needs focus
      // back from the sidebar row (or after Settings closed over it).
      if (placeholderId === id) reactivate(id);
      else if (largeView.isActive(id)) {
        const s = largeFiles.get(id);
        if (s?.status === "ready" && !s.readOnly && !phoneListOpen()) view.focus();
      } else if (!phoneListOpen()) view.focus();
      return;
    }
    // Park the live state before swapping, so undo history survives the
    // switch. Never park the placeholder or a large-file window state (the
    // large-file manager owns its session and scroll offset separately).
    if (previousId && largeView.isActive(previousId)) {
      largeView.deactivate();
    } else if (previousId && previousId !== placeholderId) {
      states.set(previousId, view.state);
      scrolls.set(previousId, view.scrollSnapshot());
    }
    const nextState = stateFor(id);
    if (!nextState) return; // Large-file view mounted directly.
    view.setState(nextState);
    if (placeholderId !== id) {
      restoreScroll(id);
      notifyPlainIfActive(id);
    }
    // Do not focus a hidden editor behind the phone note list: it steals focus
    // from the list and can pull up the on-screen keyboard.
    if (!phoneListOpen()) view.focus();
    runPendingReveal(id);
  });

  // The keyring locked (architecture.md §5). Every decoded state goes, which
  // takes its undo history with it, and the document on screen becomes the
  // placeholder. Deliberately without stateFor(): a decode attempt here would
  // fail and open an unlock prompt the moment the user asked to lock.
  store.events.addEventListener("lock", (event) => {
    const { ids } = /** @type {CustomEvent} */ (event).detail;
    for (const id of ids) {
      states.delete(id);
      if (largeFiles.has(id)) {
        if (largeView.isActive(id)) largeView.deactivate();
        largeFiles.close(id);
      }
    }
    // Before the early return below: a decode of some other document may be in
    // flight, and it must not cache its plaintext state now either.
    generation++;
    decodingId = null;
    const active = store.activeId;
    if (!active || !ids.includes(active)) return;
    placeholderId = active;
    view.setState(createLockedState(store.isPinLocked(active) ? PIN_TEXT : undefined));
  });

  // The placeholder says "Click to…": a click asks again. The first ask
  // comes on activation; after a cancel, this is the way back, and on a
  // phone (the drawer closed) the only one.
  view.dom.addEventListener("click", () => {
    const active = store.activeId;
    if (!active || placeholderId !== active) return;
    if (store.isPinLocked(active)) askPin(active);
    else if (store.get(active)?.enc) askUnlock(active);
  });

  // The identity is back. Only a document that is showing the placeholder has
  // anything to do; every other state is still valid.
  store.events.addEventListener("unlock", () => {
    const active = store.activeId;
    if (active && placeholderId === active) reactivate(active);
  });

  // A file came back (a reconnect, §23). Only a tab that shows the
  // placeholder has anything to do: it reads the file again.
  store.events.addEventListener("available", (event) => {
    const { id } = /** @type {CustomEvent} */ (event).detail;
    if (id === store.activeId && placeholderId === id) reactivate(id);
  });

  store.events.addEventListener("evict", (event) => {
    const { id } = /** @type {CustomEvent} */ (event).detail;
    states.delete(id);
    scrolls.delete(id);
    autoPlainIds.delete(id);
    if (largeView.isActive(id)) largeView.deactivate();
    if (largeFiles.has(id)) largeFiles.close(id);
    // A closed buffer's placeholder is gone with it; leaving the id here would
    // make the next "active" skip parking a state that is a real document.
    if (placeholderId === id) placeholderId = null;
  });

  // A note's spellcheck languages changed (a click, another window, a pull).
  // That changes no text, so the lint would not run on its own.
  store.events.addEventListener("spell", () => relintAll());

  // The buffer's language changed (a paste, or the syntax command). The mode
  // swaps through the compartment, so the text, the selection and the undo
  // history all survive it.
  store.events.addEventListener("lang", (event) => {
    const { id, lang } = /** @type {CustomEvent} */ (event).detail;
    autoPlainIds.delete(id);
    if (largeFiles.has(id)) {
      largeView.setLang(id, lang);
      return;
    }
    // A parked buffer gets the same reconfiguration applied to its cached
    // state. Without this it would keep the old mode until it is evicted,
    // because stateFor only builds a state once.
    reconfigureBufferLang(id, lang);
  });

  // A file changed on disk and the store took the new text. The document is
  // replaced with one dispatched change instead of a fresh state, so the undo
  // history survives and the reload itself is undoable.
  store.events.addEventListener("replace", (event) => {
    const { id, content } = /** @type {CustomEvent} */ (event).detail;
    const live = id === store.activeId;
    // No cached state means the buffer was never opened here; its next
    // activation builds from the record, which already holds the new text.
    const base = live ? view.state : states.get(id);
    if (!base) return;
    const transaction = base.update({
      changes: { from: 0, to: base.doc.length, insert: content },
      // Own undo step, and marked with replaceAnnotation so baseExtensions
      // never echoes an external reload back into store.updateContent.
      annotations: [isolateHistory.of("full"), replaceAnnotation.of(true)],
    });
    if (live) {
      view.dispatch(transaction);
      return;
    }
    states.set(id, transaction.state);
    // The parked scroll snapshot points into the old text. Mapped through the
    // change it keeps roughly the same place; a snapshot the change swallowed
    // whole is dropped, and the buffer comes back at the top.
    const snapshot = scrolls.get(id);
    if (snapshot) {
      const mapped = snapshot.map(transaction.changes);
      if (mapped) scrolls.set(id, mapped);
      else scrolls.delete(id);
    }
  });

  /**
   * Word wrap on or off: the document on screen and every parked state, so a
   * buffer switched to later does not come back with the old setting. The
   * active id's parked copy is stale (the view holds the live state and parks
   * it on the next switch), so it is skipped, as in the lang handler above.
   * @param {boolean} on
   */
  function setWordWrap(on) {
    wordWrap = on;
    const effects = wrapCompartment.reconfigure(wrapExtension());
    // Harmless on a locked placeholder: a state without the compartment
    // ignores the effect.
    view.dispatch({ effects });
    for (const [id, state] of states) {
      if (id !== store.activeId) states.set(id, state.update({ effects }).state);
    }
    largeView.onWordWrapChanged();
  }

  /** Format the active note (normal CodeMirror or large-file streaming session). */
  function formatDocument() {
    const id = store.activeId;
    if (id && largeView.isActive(id)) {
      return largeView.formatDocument();
    }
    view.focus();
    const lang = id ? formatLangFor(id, view.state.doc) : "plain";
    return runFormatOnView(view, lang);
  }

  return {
    view,
    states,
    reveal,
    setWordWrap,
    formatDocument,
    awaitDecode: () => decodingDone,
    largeFiles,
    largeView,
    getLargeStatus: () => largeView.getStatusInfo(),
  };
}
