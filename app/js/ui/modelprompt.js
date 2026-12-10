// @ts-check
// "Ask model (vllm)": modal prompt dialog (Proposal A). The user picks
// Selection or Whole note, writes a custom prompt, reviews the model's answer
// inside the dialog, and chooses Replace, Insert below, New note, Copy, or
// Ask again.

import { isolateHistory } from "@codemirror/commands";
import { isNoAnswer } from "../model/timelimit.js";
import { phoneMode } from "./shell.js";
import { countWordsInDoc } from "./statustext.js";

const MAX_PROMPT_CHARS = 20_000;
const MAX_TEXT_CHARS = 200_000;

/** @param {number} n */
function wordsLabel(n) {
  return `${n} ${n === 1 ? "word" : "words"}`;
}

/**
 * Format a failed model call into a plain user-facing sentence.
 * @param {unknown} err
 * @param {boolean} serverHadModel
 */
function formatModelError(err, serverHadModel) {
  if (isNoAnswer(err)) return "The model did not answer in time.";
  const status = /** @type {any} */ (err)?.status;
  const detail = /** @type {any} */ (err)?.detail;
  if (detail === "prompt too long") return "The prompt is too long (limit: 20,000 characters).";
  if (detail === "text too long") return "The text is too long (limit: 200,000 characters). Select a smaller part.";
  if (detail === "no model") return "The sync server has no model configured.";
  // A server binary from before POST /api/model/prompt returns a plain 404
  // while GET /api/model already reported `diacritics: true`.
  if (status === 404 && serverHadModel) return "Update the sync server to use Ask model (vllm).";
  if (status === 413) return "The text is too long for the server. Select a smaller part.";
  if (status === 502) return "The model did not answer. Check that vLLM is running.";
  if (status === 504) return "The model did not answer in time.";
  if (status === 401) return "The sync server refused this device's token.";
  return "Could not reach the sync server.";
}

/**
 * Match the selection's trailing `\n` when replacing it: a triple-click
 * selection includes the line's trailing `\n`, while chat models return the
 * rewritten line without one. Preserving that `\n` keeps the next line from
 * being glued onto the end; stripping an extra trailing `\n` when the
 * selection was mid-line keeps a phrase replacement on one line.
 * Both `sent` (from CodeMirror `Text`) and `answer` (normalized on arrival)
 * use `\n` line endings only.
 * @param {string} sent
 * @param {string} answer
 */
function alignTrailingNewline(sent, answer) {
  if (!answer) return answer;
  if (sent.endsWith("\n") && !answer.endsWith("\n")) return answer + "\n";
  if (!sent.endsWith("\n") && answer.endsWith("\n")) return answer.slice(0, -1);
  return answer;
}

/**
 * @param {{
 *   view: import("@codemirror/view").EditorView,
 *   modelName?: string,
 *   serverHadModel?: boolean,
 *   preferWholeNote?: boolean,
 *   ask: (prompt: string, text: string, signal: AbortSignal) => Promise<string>,
 *   openNewNote: (content: string) => Promise<void>,
 *   onApplied: (message: string) => void,
 *   stillHere: () => boolean,
 * }} opts
 * @returns {Promise<void>}
 */
export function showModelPrompt(opts) {
  const { view } = opts;
  const startState = view.state;
  const startDoc = startState.doc;
  const multiSelection = startState.selection.ranges.length > 1;
  const sel = startState.selection.main;
  const selWords = multiSelection || sel.empty ? 0 : countWordsInDoc(startDoc, sel.from, sel.to);
  const allWords = countWordsInDoc(startDoc);
  // Multi-cursor selections and whitespace-only selections disable Selection so
  // secondary ranges are never silently dropped and blank spaces are never sent.
  const hasSelection =
    !multiSelection &&
    !sel.empty &&
    (selWords > 0 || startDoc.sliceString(sel.from, sel.to).trim().length > 0);

  /** @type {"selection" | "whole"} */
  let scope = hasSelection && !opts.preferWholeNote ? "selection" : "whole";
  /** @type {string | null} */
  let answer = null;
  /** @type {"selection" | "whole" | null} */
  let answeredScope = null;
  /** @type {AbortController | null} */
  let inFlight = null;
  let focusEditorOnClose = false;

  const dialog = document.createElement("dialog");
  dialog.className = "vrtti-dialog model-dialog";
  dialog.setAttribute("aria-label", "Ask model (vllm)");
  // Global shortcuts listen on window (shortcuts.js, desktop.js), so Alt+W or
  // Alt+N here would close or switch buffers behind the open modal. Escape
  // still propagates so <dialog> closes itself natively.
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") event.stopPropagation();
  });

  const headRow = document.createElement("div");
  headRow.className = "dialog-head-row";
  const heading = document.createElement("h2");
  heading.className = "dialog-title";
  heading.textContent = "Ask model (vllm)";
  headRow.appendChild(heading);
  if (opts.modelName) {
    const tag = document.createElement("span");
    tag.className = "dialog-model-tag";
    tag.textContent = opts.modelName;
    headRow.appendChild(tag);
  }

  const body = document.createElement("div");
  body.className = "dialog-body";

  // ---- Scope selector (Selection vs Whole note) -----------------------------

  const scopeWrap = document.createElement("div");
  scopeWrap.className = "dialog-field";
  const scopeLabel = document.createElement("span");
  scopeLabel.textContent = "Send";
  const scopeRow = document.createElement("div");
  scopeRow.className = "model-scope-row";
  scopeRow.setAttribute("role", "group");
  scopeRow.setAttribute("aria-label", "Text to send");

  /**
   * @param {"selection" | "whole"} id
   * @param {string} name
   * @param {string} countText
   */
  function makeScopeButton(id, name, countText) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "model-scope-btn";
    const left = document.createElement("span");
    left.textContent = name;
    const right = document.createElement("span");
    right.className = "model-scope-count";
    right.textContent = countText;
    btn.append(left, right);
    btn.addEventListener("click", () => {
      if (inFlight || scope === id) return;
      scope = id;
      // Switching scope after an answer arrived invalidates that answer:
      // keeping it active would let Replace overwrite the whole note with a
      // one-sentence selection answer (or vice versa).
      if (answer !== null && answeredScope !== scope) {
        answer = null;
        answeredScope = null;
      }
      clearError();
      paint();
    });
    return btn;
  }

  const selCountLabel = hasSelection ? wordsLabel(selWords) : multiSelection ? "multiple" : "none";
  const selBtn = makeScopeButton("selection", "Selection", selCountLabel);
  const wholeBtn = makeScopeButton("whole", "Whole note", wordsLabel(allWords));
  scopeRow.append(selBtn, wholeBtn);
  scopeWrap.append(scopeLabel, scopeRow);
  body.appendChild(scopeWrap);

  // ---- Prompt textarea ------------------------------------------------------

  const promptWrap = document.createElement("label");
  promptWrap.className = "dialog-field";
  const promptHead = document.createElement("span");
  promptHead.className = "dialog-field-head";
  const promptTitle = document.createElement("span");
  promptTitle.textContent = "Prompt";
  promptHead.appendChild(promptTitle);
  if (!phoneMode()) {
    const shortcutHint = document.createElement("span");
    shortcutHint.className = "settings-hint";
    shortcutHint.textContent = "Ctrl+Enter to ask";
    promptHead.appendChild(shortcutHint);
  }
  const textarea = document.createElement("textarea");
  textarea.className = "dialog-input model-prompt-input";
  textarea.rows = 3;
  textarea.placeholder = "e.g. help me phrase this better, translate this to english";
  textarea.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      if (!inFlight) void send();
    }
  });
  promptWrap.append(promptHead, textarea);
  body.appendChild(promptWrap);

  // ---- Waiting bar ----------------------------------------------------------

  const waitingBar = document.createElement("div");
  waitingBar.className = "model-waiting";
  waitingBar.hidden = true;
  const waitingText = document.createElement("span");
  const stopBtn = document.createElement("button");
  stopBtn.type = "button";
  stopBtn.className = "settings-button";
  stopBtn.textContent = "Stop";
  stopBtn.addEventListener("click", () => {
    if (!inFlight) return;
    // Clear inFlight synchronously before abort() so a response settling in the
    // same microtask turn sees `inFlight !== controller` and never freezes busy.
    const active = inFlight;
    inFlight = null;
    active.abort();
    paint();
    textarea.focus();
  });
  waitingBar.append(waitingText, stopBtn);
  body.appendChild(waitingBar);

  // ---- Answer view ----------------------------------------------------------

  const answerWrap = document.createElement("div");
  answerWrap.className = "dialog-field";
  answerWrap.hidden = true;
  const answerHead = document.createElement("span");
  answerHead.className = "dialog-field-head";
  const answerTitle = document.createElement("span");
  answerTitle.textContent = "Answer";
  const answerHint = document.createElement("span");
  answerHint.className = "settings-hint";
  answerHint.textContent = "Select text or choose how to apply";
  answerHead.append(answerTitle, answerHint);
  const answerBox = document.createElement("pre");
  answerBox.className = "dialog-secret model-answer-box";
  answerBox.tabIndex = 0;
  answerWrap.append(answerHead, answerBox);
  body.appendChild(answerWrap);

  const privacyHint = document.createElement("p");
  privacyHint.className = "settings-hint";
  privacyHint.textContent =
    "Sends the plain text to your server's vLLM model. Nothing is written to the server log.";
  body.appendChild(privacyHint);

  const errorEl = document.createElement("p");
  errorEl.className = "dialog-error";
  errorEl.hidden = true;
  body.appendChild(errorEl);

  const actions = document.createElement("div");
  actions.className = "dialog-actions";

  dialog.append(headRow, body, actions);

  /** @param {string} msg */
  function showError(msg) {
    errorEl.textContent = msg;
    errorEl.hidden = false;
  }

  function clearError() {
    errorEl.hidden = true;
    errorEl.textContent = "";
  }

  /**
   * @param {string} label
   * @param {() => void} onClick
   * @param {boolean} [primary]
   */
  function actionButton(label, onClick, primary = false) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = primary ? "settings-button dialog-primary" : "settings-button";
    btn.textContent = label;
    btn.addEventListener("click", onClick);
    return btn;
  }

  function paint() {
    const busy = inFlight !== null;
    const hasAns = answer !== null && !busy;

    selBtn.disabled = !hasSelection || busy;
    wholeBtn.disabled = busy;
    selBtn.setAttribute("aria-pressed", String(scope === "selection"));
    wholeBtn.setAttribute("aria-pressed", String(scope === "whole"));

    textarea.disabled = busy;
    textarea.rows = hasAns ? 2 : 3;

    waitingBar.hidden = !busy;
    if (busy) {
      const words = scope === "selection" ? selWords : allWords;
      waitingText.textContent = `Asking model (${wordsLabel(words)})…`;
    }

    answerWrap.hidden = !hasAns;
    if (hasAns) answerBox.textContent = answer ?? "";
    privacyHint.hidden = hasAns || busy;

    actions.replaceChildren();
    if (hasAns) {
      const left = document.createElement("div");
      left.className = "dialog-actions-left";
      left.append(
        actionButton("Cancel", () => dialog.close("cancel")),
        actionButton("Ask again", () => void send())
      );

      const copyBtn = actionButton("Copy", async () => {
        if (answer === null) return;
        try {
          await navigator.clipboard.writeText(answer);
          copyBtn.textContent = "Copied";
        } catch {
          showError("Copy failed. Select the answer text and copy it by hand.");
        }
      });

      const newNoteBtn = actionButton("New note", async () => {
        if (answer === null) return;
        newNoteBtn.disabled = true;
        try {
          await opts.openNewNote(answer);
          focusEditorOnClose = true;
          dialog.close("new");
        } catch {
          newNoteBtn.disabled = false;
          showError("Could not create a new note.");
        }
      });

      const insertBtn = actionButton("Insert below", () => applyInsert());
      const replaceBtn = actionButton("Replace", () => applyReplace(), true);
      actions.append(left, copyBtn, newNoteBtn, insertBtn, replaceBtn);
    } else {
      const cancelBtn = actionButton("Cancel", () => dialog.close("cancel"));
      const askBtn = actionButton("Ask", () => void send(), true);
      askBtn.disabled = busy;
      actions.append(cancelBtn, askBtn);
    }
  }

  function targetSlice() {
    return scope === "selection"
      ? startDoc.sliceString(sel.from, sel.to)
      : startDoc.toString();
  }

  async function send() {
    clearError();
    const promptText = textarea.value.trim();
    if (!promptText) {
      showError("Enter a prompt.");
      textarea.focus();
      return;
    }
    if (promptText.length > MAX_PROMPT_CHARS) {
      showError("The prompt is too long (limit: 20,000 characters).");
      return;
    }
    if (scope === "selection" && sel.to - sel.from > MAX_TEXT_CHARS) {
      showError("The selection is too long (limit: 200,000 characters). Select a smaller part.");
      return;
    }
    if (scope === "whole" && startDoc.length > MAX_TEXT_CHARS) {
      showError("The note is too long (limit: 200,000 characters). Select a smaller part.");
      return;
    }
    const text = targetSlice();
    if (!text.trim()) {
      showError(scope === "selection" ? "The selection has no text to send." : "The note has no text to send.");
      return;
    }

    const reqScope = scope;
    const controller = new AbortController();
    inFlight = controller;
    paint();

    try {
      const reply = await opts.ask(promptText, text, controller.signal);
      if (inFlight !== controller) return;
      // Normalize CRLF/CR to LF before storing: CodeMirror folds `\r\n` (2 UTF-16
      // units) into 1 document newline unit on dispatch, so raw `\r\n` would make
      // `from + insert.length` overshoot the document end and throw RangeError.
      const normalized = reply.replace(/\r\n?/g, "\n");
      inFlight = null;
      if (!normalized.trim()) {
        paint();
        showError("The model returned an empty answer.");
        return;
      }
      answer = normalized;
      answeredScope = reqScope;
      paint();
    } catch (err) {
      if (inFlight !== controller) return;
      inFlight = null;
      paint();
      if (controller.signal.aborted) {
        textarea.focus();
        return;
      }
      showError(formatModelError(err, Boolean(opts.serverHadModel)));
    }
  }

  function guardUnchanged() {
    if (!opts.stillHere() || view.state.doc !== startDoc) {
      showError("The note changed while the dialog was open. Copy the answer or open it as a new note.");
      return false;
    }
    return true;
  }

  function applyReplace() {
    if (answer === null || !answeredScope || !guardUnchanged()) return;
    if (answeredScope === "selection") {
      const sent = startDoc.sliceString(sel.from, sel.to);
      const insert = alignTrailingNewline(sent, answer);
      const selEnd = sel.from + (insert.endsWith("\n") ? insert.length - 1 : insert.length);
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert },
        selection: { anchor: sel.from, head: Math.max(sel.from, selEnd) },
        scrollIntoView: true,
        annotations: isolateHistory.of("full"),
        userEvent: "input.model",
      });
      opts.onApplied("replaced selection");
    } else {
      view.dispatch({
        changes: { from: 0, to: startDoc.length, insert: answer },
        selection: { anchor: 0 },
        scrollIntoView: true,
        annotations: isolateHistory.of("full"),
        userEvent: "input.model",
      });
      opts.onApplied("replaced note");
    }
    focusEditorOnClose = true;
    dialog.close("replace");
  }

  function applyInsert() {
    if (answer === null || !answeredScope || !guardUnchanged()) return;
    const clean = answer.endsWith("\n") ? answer.slice(0, -1) : answer;
    if (answeredScope === "selection") {
      // Insert after the last line touched by the selection so a mid-sentence
      // selection never splits the rest of the original sentence below the answer.
      const lastPos = sel.to > sel.from && startDoc.sliceString(sel.to - 1, sel.to) === "\n" ? sel.to - 1 : sel.to;
      const at = startDoc.lineAt(lastPos).to;
      const prefix = at === 0 ? "" : "\n\n";
      const insert = prefix + clean;
      view.dispatch({
        changes: { from: at, to: at, insert },
        selection: { anchor: at + prefix.length, head: at + insert.length },
        scrollIntoView: true,
        annotations: isolateHistory.of("full"),
        userEvent: "input.model",
      });
    } else {
      const len = startDoc.length;
      const tail = startDoc.sliceString(Math.max(0, len - 2), len);
      const prefix = len === 0 ? "" : tail === "\n\n" ? "" : tail.endsWith("\n") ? "\n" : "\n\n";
      const insert = prefix + clean;
      view.dispatch({
        changes: { from: len, to: len, insert },
        selection: { anchor: len + prefix.length, head: len + insert.length },
        scrollIntoView: true,
        annotations: isolateHistory.of("full"),
        userEvent: "input.model",
      });
    }
    opts.onApplied("inserted model answer");
    focusEditorOnClose = true;
    dialog.close("insert");
  }

  paint();

  const returnFocus = document.activeElement;
  document.body.appendChild(dialog);
  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => {
        // Closing via Escape or Cancel aborts any pending fetch so the server
        // cancels the upstream vLLM request at once.
        const active = inFlight;
        inFlight = null;
        active?.abort();
        dialog.remove();
        if (focusEditorOnClose) view.focus();
        else if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus();
        resolve();
      },
      { once: true }
    );
    dialog.showModal();
    // showModal() focuses the first button in DOM order (Selection); move focus
    // straight to the prompt box so typing starts immediately.
    textarea.focus();
  });
}
