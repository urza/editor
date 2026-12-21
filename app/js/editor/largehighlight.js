// @ts-check
// Fast viewport-only Mariana syntax highlighter for large-file windowed mode.
//
// Tokenizes ONLY `view.visibleRanges` (typically 2-12 KiB of text) instead of
// building a full Lezer AST, starting from the exact 1-byte lexical state at
// `windowStart` computed by Rust (`bigfile.rs`) or the Web Worker
// (`largefile.worker.js`). Per-4-KiB checkpoints inside the active 20-96 KiB
// window keep mid-window scroll and typing updates under ~0.5 ms.

import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin } from "@codemirror/view";
import {
  LEX_BLOCK_COMMENT,
  LEX_CS_AT,
  LEX_CS_VERBATIM,
  LEX_DQ_STRING,
  LEX_ESCAPED,
  LEX_HTML_ATTR_DQ,
  LEX_HTML_ATTR_SQ,
  LEX_HTML_COMMENT,
  LEX_HTML_COMMENT_D1,
  LEX_HTML_COMMENT_D2,
  LEX_HTML_LT,
  LEX_HTML_LT_BANG,
  LEX_HTML_LT_BD,
  LEX_HTML_TAG,
  LEX_LINE_COMMENT,
  LEX_MD_BOL,
  LEX_MD_FENCE_BT_BOL,
  LEX_MD_FENCE_BT_MID,
  LEX_MD_FENCE_TL_BOL,
  LEX_MD_FENCE_TL_MID,
  LEX_MD_MID,
  LEX_NORMAL,
  LEX_SLASH,
  LEX_SQ_STRING,
  LEX_TEMPLATE,
  advanceLexState,
  normalizeLexLang,
} from "./lexstate.js";

const CHECKPOINT_STEP = 4096;

/** @type {StateEffect<{ lang: string, startLexState: number }>} */
export const setLargeHighlightConfig = StateEffect.define();

/** Holds the active window's language id and exact lexical state at offset 0. */
const highlightConfigField = StateField.define({
  create() {
    return { lang: "plain", startLexState: LEX_NORMAL };
  },
  update(value, tr) {
    for (const eff of tr.effects) {
      if (eff.is(setLargeHighlightConfig)) return eff.value;
    }
    return value;
  },
});

// Mariana palette marks matching `marianaHighlight` and `marianaTheme` in editor.js.
const M_COMMENT = Decoration.mark({ class: "cm-lh-comment" });
const M_STRING = Decoration.mark({ class: "cm-lh-string" });
const M_NUMBER = Decoration.mark({ class: "cm-lh-number" });
const M_KEYWORD = Decoration.mark({ class: "cm-lh-keyword" });
const M_OPERATOR = Decoration.mark({ class: "cm-lh-operator" });
const M_FUNC = Decoration.mark({ class: "cm-lh-func" });
const M_PROP = Decoration.mark({ class: "cm-lh-prop" });
const M_ATOM = Decoration.mark({ class: "cm-lh-atom" });
const M_TAG = Decoration.mark({ class: "cm-lh-tag" });
const M_HEADING = Decoration.mark({ class: "cm-lh-heading" });
const M_HEADING1 = Decoration.mark({ class: "cm-lh-heading1" });
const M_HEADING_MARK = Decoration.mark({ class: "cm-lh-headingMark" });
const M_BULLET = Decoration.mark({ class: "cm-lh-bullet" });
const M_MONO = Decoration.mark({ class: "cm-lh-mono" });

export const largeHighlightTheme = EditorView.baseTheme({
  ".cm-lh-comment": { color: "#A6ACB9" },
  ".cm-lh-string": { color: "#99C794" },
  ".cm-lh-number": { color: "#F9AE58" },
  ".cm-lh-keyword": { color: "#C695C6" },
  ".cm-lh-operator": { color: "#F97B58" },
  ".cm-lh-func": { color: "#6699CC" },
  ".cm-lh-prop": { color: "#5FB4B4" },
  ".cm-lh-atom": { color: "#EC5F66", fontStyle: "italic" },
  ".cm-lh-tag": { color: "#EC5F66" },
  ".cm-lh-heading": { fontWeight: "bold" },
  ".cm-lh-heading1": { color: "#EC5F66", fontWeight: "bold" },
  ".cm-lh-headingMark": { color: "#F97B58", fontWeight: "bold" },
  ".cm-lh-bullet": { color: "#F9AE58" },
  ".cm-lh-mono": { backgroundColor: "#3E4852" },
});

// Space-separated keyword sets (kept off standalone `import "..."` form so
// tools/check_imports.py never mistakes a keyword list for an ES import).
const JS_KEYWORDS = new Set(
  "as async await break case catch class const continue debugger default delete do else enum export extends finally for from function get if implements in instanceof interface let new of package private protected public return set static super switch this throw try type typeof var void while with yield".split(
    " "
  )
);
const JS_ATOMS = new Set("true false null undefined NaN Infinity".split(" "));

const CS_KEYWORDS = new Set(
  "abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern finally fixed for foreach goto if implicit in interface internal is lock namespace new operator out override params partial private protected public readonly record ref required return sealed sizeof stackalloc static struct switch this throw try typeof unchecked unsafe using var virtual void volatile where while yield get set init".split(
    " "
  )
);
const CS_TYPES = new Set(
  "bool byte char decimal double float int long nint nuint object sbyte short string uint ulong ushort dynamic Task ValueTask".split(
    " "
  )
);
const CS_ATOMS = new Set("true false null".split(" "));

/** @param {number} c */
function isWordStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

/** @param {number} c */
function isWordChar(c) {
  return isWordStart(c) || (c >= 48 && c <= 57);
}

/** @param {number} c */
function isDigit(c) {
  return c >= 48 && c <= 57;
}

/**
 * Push a non-empty decoration range if it overlaps `[visFrom, visTo]`.
 * @param {import("@codemirror/state").Range<Decoration>[]} out
 * @param {Decoration} mark
 * @param {number} from
 * @param {number} to
 * @param {number} visFrom
 * @param {number} visTo
 */
function addMark(out, mark, from, to, visFrom, visTo) {
  const a = from < visFrom ? visFrom : from;
  const b = to > visTo ? visTo : to;
  if (b > a) out.push(mark.range(a, b));
}

/**
 * Tokenize `text` inside `[scanFrom, visTo]` starting from `startState`,
 * emitting Mariana decorations only within `[visFrom, visTo]`.
 * @param {string} family
 * @param {string} text
 * @param {number} scanFrom
 * @param {number} visFrom
 * @param {number} visTo
 * @param {number} startState
 * @param {import("@codemirror/state").Range<Decoration>[]} out
 */
function tokenizeRange(family, text, scanFrom, visFrom, visTo, startState, out) {
  if (family === "json") {
    tokenizeJson(text, scanFrom, visFrom, visTo, startState, out);
  } else if (family === "js") {
    tokenizeCLike(text, scanFrom, visFrom, visTo, startState, false, out);
  } else if (family === "csharp") {
    tokenizeCLike(text, scanFrom, visFrom, visTo, startState, true, out);
  } else if (family === "css") {
    tokenizeCss(text, scanFrom, visFrom, visTo, startState, out);
  } else if (family === "html") {
    tokenizeHtml(text, scanFrom, visFrom, visTo, startState, out);
  } else if (family === "markdown") {
    tokenizeMarkdown(text, scanFrom, visFrom, visTo, startState, out);
  }
}

/** Check if the next non-whitespace char after `pos` in `text` is `:`. @param {string} text @param {number} pos */
function followedByColon(text, pos) {
  const cap = Math.min(text.length, pos + 64);
  for (let i = pos; i < cap; i++) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) continue;
    return c === 58;
  }
  return false;
}

/**
 * Fast JSON / JSONC tokenizer. Distinguishes property keys (`#5FB4B4`) from
 * string values (`#99C794`) by peeking past the closing quote for `:`.
 * @param {string} text
 * @param {number} scanFrom
 * @param {number} visFrom
 * @param {number} visTo
 * @param {number} state
 * @param {import("@codemirror/state").Range<Decoration>[]} out
 */
function tokenizeJson(text, scanFrom, visFrom, visTo, state, out) {
  let i = scanFrom;
  const len = text.length;
  const limit = Math.min(visTo, len);

  while (i < limit) {
    const mode = state & 0x7f;

    if (mode === LEX_DQ_STRING) {
      const start = i;
      let esc = (state & LEX_ESCAPED) !== 0;
      let closed = false;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (esc) {
          esc = false;
          if (c === 10) {
            i++;
            break;
          }
          i++;
          continue;
        }
        if (c === 92) {
          esc = true;
          i++;
          continue;
        }
        if (c === 34) {
          i++;
          closed = true;
          break;
        }
        if (c === 10) {
          i++;
          break;
        }
        if (i >= limit + 256) {
          // Giant string spanning past visible end: color visible part and stop.
          addMark(out, M_STRING, start, limit, visFrom, visTo);
          return;
        }
        i++;
      }
      const isKey = closed && followedByColon(text, i);
      addMark(out, isKey ? M_PROP : M_STRING, start, i, visFrom, visTo);
      state = LEX_NORMAL;
      continue;
    }

    if (mode === LEX_LINE_COMMENT) {
      const start = i;
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? limit : Math.min(nl, limit);
      addMark(out, M_COMMENT, start, i, visFrom, visTo);
      if (nl >= 0 && nl < limit) i = nl + 1;
      state = LEX_NORMAL;
      continue;
    }

    if (mode === LEX_BLOCK_COMMENT) {
      const start = i;
      let star = (state & LEX_ESCAPED) !== 0;
      while (i < limit) {
        const c = text.charCodeAt(i);
        if (star && c === 47) {
          i++;
          state = LEX_NORMAL;
          break;
        }
        star = c === 42;
        i++;
      }
      addMark(out, M_COMMENT, start, i, visFrom, visTo);
      continue;
    }

    if (mode === LEX_SLASH) {
      const c = text.charCodeAt(i);
      if (c === 47) {
        const start = i;
        const nl = text.indexOf("\n", i + 1);
        i = nl < 0 ? limit : Math.min(nl, limit);
        addMark(out, M_COMMENT, start, i, visFrom, visTo);
        state = LEX_NORMAL;
        continue;
      }
      if (c === 42) {
        state = LEX_BLOCK_COMMENT;
        const start = i;
        i++;
        let star = false;
        while (i < limit) {
          const ch = text.charCodeAt(i);
          if (star && ch === 47) {
            i++;
            state = LEX_NORMAL;
            break;
          }
          star = ch === 42;
          i++;
        }
        addMark(out, M_COMMENT, start, i, visFrom, visTo);
        continue;
      }
      state = LEX_NORMAL;
      continue;
    }

    // LEX_NORMAL
    const c = text.charCodeAt(i);
    if (c === 34) { // "
      const start = i;
      i++;
      let closed = false;
      // Scan past `limit` slightly (up to 256 chars) so a key ending right at
      // the viewport edge still sees its closing quote and `:`.
      const strCap = Math.min(len, limit + 256);
      while (i < strCap) {
        const ch = text.charCodeAt(i);
        if (ch === 92) {
          i += 2;
          continue;
        }
        if (ch === 34) {
          i++;
          closed = true;
          break;
        }
        if (ch === 10) {
          break;
        }
        i++;
      }
      if (!closed && i >= limit) {
        addMark(out, M_STRING, start, limit, visFrom, visTo);
        return;
      }
      const isKey = closed && followedByColon(text, i);
      addMark(out, isKey ? M_PROP : M_STRING, start, i, visFrom, visTo);
      continue;
    }

    if (c === 47 && i + 1 < len) {
      const n = text.charCodeAt(i + 1);
      if (n === 47) {
        const start = i;
        const nl = text.indexOf("\n", i + 2);
        i = nl < 0 ? limit : Math.min(nl, limit);
        addMark(out, M_COMMENT, start, i, visFrom, visTo);
        continue;
      }
      if (n === 42) {
        const start = i;
        const end = text.indexOf("*/", i + 2);
        i = end < 0 ? limit : Math.min(end + 2, limit);
        addMark(out, M_COMMENT, start, i, visFrom, visTo);
        continue;
      }
    }

    if (
      (c >= 48 && c <= 57) ||
      (c === 45 && i + 1 < len && isDigit(text.charCodeAt(i + 1)))
    ) {
      const start = i;
      i++;
      while (i < len) {
        const ch = text.charCodeAt(i);
        if (
          (ch >= 48 && ch <= 57) ||
          ch === 46 ||
          ch === 101 ||
          ch === 69 ||
          ch === 43 ||
          ch === 45
        ) {
          i++;
        } else {
          break;
        }
      }
      addMark(out, M_NUMBER, start, i, visFrom, visTo);
      continue;
    }

    if (c === 116 && text.startsWith("true", i) && !isWordChar(text.charCodeAt(i + 4))) {
      addMark(out, M_ATOM, i, i + 4, visFrom, visTo);
      i += 4;
      continue;
    }
    if (c === 102 && text.startsWith("false", i) && !isWordChar(text.charCodeAt(i + 5))) {
      addMark(out, M_ATOM, i, i + 5, visFrom, visTo);
      i += 5;
      continue;
    }
    if (c === 110 && text.startsWith("null", i) && !isWordChar(text.charCodeAt(i + 4))) {
      addMark(out, M_ATOM, i, i + 4, visFrom, visTo);
      i += 4;
      continue;
    }

    i++;
  }
}

/**
 * Fast JS/TS/JSX/TSX and C# tokenizer for viewport highlighting.
 * @param {string} text
 * @param {number} scanFrom
 * @param {number} visFrom
 * @param {number} visTo
 * @param {number} state
 * @param {boolean} isCSharp
 * @param {import("@codemirror/state").Range<Decoration>[]} out
 */
function tokenizeCLike(text, scanFrom, visFrom, visTo, state, isCSharp, out) {
  const keywords = isCSharp ? CS_KEYWORDS : JS_KEYWORDS;
  const atoms = isCSharp ? CS_ATOMS : JS_ATOMS;
  let i = scanFrom;
  const len = text.length;
  const limit = Math.min(visTo, len);

  while (i < limit) {
    const mode = state & 0x7f;

    if (mode === LEX_DQ_STRING || mode === LEX_SQ_STRING || mode === LEX_TEMPLATE) {
      const quote = mode === LEX_DQ_STRING ? 34 : mode === LEX_SQ_STRING ? 39 : 96;
      const stopOnNl = mode !== LEX_TEMPLATE;
      const start = i;
      let esc = (state & LEX_ESCAPED) !== 0;
      while (i < limit) {
        const c = text.charCodeAt(i);
        if (esc) {
          esc = false;
          i++;
          continue;
        }
        if (c === 92) {
          esc = true;
          i++;
          continue;
        }
        if (c === quote || (stopOnNl && c === 10)) {
          i++;
          state = LEX_NORMAL;
          break;
        }
        i++;
      }
      addMark(out, M_STRING, start, i, visFrom, visTo);
      continue;
    }

    if (mode === LEX_CS_VERBATIM) {
      const start = i;
      let seenQ = (state & LEX_ESCAPED) !== 0;
      while (i < limit) {
        const c = text.charCodeAt(i);
        if (seenQ) {
          if (c === 34) {
            seenQ = false;
            i++;
            continue;
          }
          state = LEX_NORMAL;
          break;
        }
        if (c === 34) {
          seenQ = true;
          i++;
          continue;
        }
        i++;
      }
      addMark(out, M_STRING, start, i, visFrom, visTo);
      continue;
    }

    if (mode === LEX_LINE_COMMENT) {
      const start = i;
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? limit : Math.min(nl, limit);
      addMark(out, M_COMMENT, start, i, visFrom, visTo);
      if (nl >= 0 && nl < limit) i = nl + 1;
      state = LEX_NORMAL;
      continue;
    }

    if (mode === LEX_BLOCK_COMMENT) {
      const start = i;
      let star = (state & LEX_ESCAPED) !== 0;
      while (i < limit) {
        const c = text.charCodeAt(i);
        if (star && c === 47) {
          i++;
          state = LEX_NORMAL;
          break;
        }
        star = c === 42;
        i++;
      }
      addMark(out, M_COMMENT, start, i, visFrom, visTo);
      continue;
    }

    if (mode === LEX_SLASH) {
      const c = text.charCodeAt(i);
      if (c === 47) {
        state = LEX_LINE_COMMENT;
        const start = i;
        const nl = text.indexOf("\n", i + 1);
        i = nl < 0 ? limit : Math.min(nl, limit);
        addMark(out, M_COMMENT, start, i, visFrom, visTo);
        state = LEX_NORMAL;
        continue;
      }
      if (c === 42) {
        state = LEX_BLOCK_COMMENT;
        const start = i;
        i++;
        let star = false;
        while (i < limit) {
          const ch = text.charCodeAt(i);
          if (star && ch === 47) {
            i++;
            state = LEX_NORMAL;
            break;
          }
          star = ch === 42;
          i++;
        }
        addMark(out, M_COMMENT, start, i, visFrom, visTo);
        continue;
      }
      state = LEX_NORMAL;
      continue;
    }

    if (mode === LEX_CS_AT) {
      if (text.charCodeAt(i) === 34) {
        const start = i;
        i++;
        state = LEX_CS_VERBATIM;
        let seenQ = false;
        while (i < limit) {
          const ch = text.charCodeAt(i);
          if (seenQ) {
            if (ch === 34) {
              seenQ = false;
              i++;
              continue;
            }
            state = LEX_NORMAL;
            break;
          }
          if (ch === 34) seenQ = true;
          i++;
        }
        addMark(out, M_STRING, start, i, visFrom, visTo);
        continue;
      }
      state = LEX_NORMAL;
      continue;
    }

    // LEX_NORMAL
    const c = text.charCodeAt(i);
    if (isCSharp && c === 64 && i + 1 < len && text.charCodeAt(i + 1) === 34) {
      const start = i;
      i += 2;
      let seenQ = false;
      while (i < limit) {
        const ch = text.charCodeAt(i);
        if (seenQ) {
          if (ch === 34) {
            seenQ = false;
            i++;
            continue;
          }
          break;
        }
        if (ch === 34) seenQ = true;
        i++;
      }
      addMark(out, M_STRING, start, i, visFrom, visTo);
      continue;
    }

    if (c === 34 || c === 39 || (!isCSharp && c === 96)) {
      const start = i;
      const quote = c;
      const stopOnNl = c !== 96;
      i++;
      let esc = false;
      while (i < limit) {
        const ch = text.charCodeAt(i);
        if (esc) {
          esc = false;
          i++;
          continue;
        }
        if (ch === 92) {
          esc = true;
          i++;
          continue;
        }
        if (ch === quote || (stopOnNl && ch === 10)) {
          i++;
          break;
        }
        i++;
      }
      addMark(out, M_STRING, start, i, visFrom, visTo);
      continue;
    }

    if (c === 47 && i + 1 < len) {
      const n = text.charCodeAt(i + 1);
      if (n === 47) {
        const start = i;
        const nl = text.indexOf("\n", i + 2);
        i = nl < 0 ? limit : Math.min(nl, limit);
        addMark(out, M_COMMENT, start, i, visFrom, visTo);
        continue;
      }
      if (n === 42) {
        const start = i;
        const end = text.indexOf("*/", i + 2);
        i = end < 0 ? limit : Math.min(end + 2, limit);
        addMark(out, M_COMMENT, start, i, visFrom, visTo);
        continue;
      }
    }

    if (isDigit(c)) {
      const start = i;
      i++;
      while (i < len) {
        const ch = text.charCodeAt(i);
        if (
          isDigit(ch) ||
          (ch >= 65 && ch <= 70) ||
          (ch >= 97 && ch <= 102) ||
          ch === 120 ||
          ch === 88 ||
          ch === 46 ||
          ch === 95 ||
          ch === 110
        ) {
          i++;
        } else {
          break;
        }
      }
      addMark(out, M_NUMBER, start, i, visFrom, visTo);
      continue;
    }

    if (isWordStart(c)) {
      const start = i;
      i++;
      while (i < len && isWordChar(text.charCodeAt(i))) i++;
      const word = text.slice(start, i);
      if (atoms.has(word)) {
        addMark(out, M_ATOM, start, i, visFrom, visTo);
      } else if (keywords.has(word)) {
        addMark(out, M_KEYWORD, start, i, visFrom, visTo);
      } else if (isCSharp && CS_TYPES.has(word)) {
        addMark(out, M_NUMBER, start, i, visFrom, visTo);
      } else if (i < len && text.charCodeAt(i) === 40) { // call `foo(`
        addMark(out, M_FUNC, start, i, visFrom, visTo);
      }
      continue;
    }

    if (
      c === 61 || // =
      c === 43 || // +
      c === 45 || // -
      c === 42 || // *
      c === 47 || // /
      c === 37 || // %
      c === 33 || // !
      c === 38 || // &
      c === 124 || // |
      c === 94 || // ^
      c === 126 || // ~
      c === 60 || // <
      c === 62 || // >
      c === 63 // ?
    ) {
      addMark(out, M_OPERATOR, i, i + 1, visFrom, visTo);
      i++;
      continue;
    }

    i++;
  }
}

/**
 * Fast CSS viewport tokenizer.
 * @param {string} text
 * @param {number} scanFrom
 * @param {number} visFrom
 * @param {number} visTo
 * @param {number} state
 * @param {import("@codemirror/state").Range<Decoration>[]} out
 */
function tokenizeCss(text, scanFrom, visFrom, visTo, state, out) {
  let i = scanFrom;
  const len = text.length;
  const limit = Math.min(visTo, len);

  while (i < limit) {
    const mode = state & 0x7f;

    if (mode === LEX_DQ_STRING || mode === LEX_SQ_STRING) {
      const quote = mode === LEX_DQ_STRING ? 34 : 39;
      const start = i;
      let esc = (state & LEX_ESCAPED) !== 0;
      while (i < limit) {
        const c = text.charCodeAt(i);
        if (esc) {
          esc = false;
          i++;
          continue;
        }
        if (c === 92) {
          esc = true;
          i++;
          continue;
        }
        if (c === quote || c === 10) {
          i++;
          state = LEX_NORMAL;
          break;
        }
        i++;
      }
      addMark(out, M_STRING, start, i, visFrom, visTo);
      continue;
    }

    if (mode === LEX_BLOCK_COMMENT) {
      const start = i;
      let star = (state & LEX_ESCAPED) !== 0;
      while (i < limit) {
        const c = text.charCodeAt(i);
        if (star && c === 47) {
          i++;
          state = LEX_NORMAL;
          break;
        }
        star = c === 42;
        i++;
      }
      addMark(out, M_COMMENT, start, i, visFrom, visTo);
      continue;
    }

    if (mode === LEX_SLASH) {
      if (text.charCodeAt(i) === 42) {
        state = LEX_BLOCK_COMMENT;
        const start = i;
        i++;
        let star = false;
        while (i < limit) {
          const ch = text.charCodeAt(i);
          if (star && ch === 47) {
            i++;
            state = LEX_NORMAL;
            break;
          }
          star = ch === 42;
          i++;
        }
        addMark(out, M_COMMENT, start, i, visFrom, visTo);
        continue;
      }
      state = LEX_NORMAL;
      continue;
    }

    // LEX_NORMAL
    const c = text.charCodeAt(i);
    if (c === 34 || c === 39) {
      const start = i;
      const quote = c;
      i++;
      let esc = false;
      while (i < limit) {
        const ch = text.charCodeAt(i);
        if (esc) {
          esc = false;
          i++;
          continue;
        }
        if (ch === 92) {
          esc = true;
          i++;
          continue;
        }
        if (ch === quote || ch === 10) {
          i++;
          break;
        }
        i++;
      }
      addMark(out, M_STRING, start, i, visFrom, visTo);
      continue;
    }
    if (c === 47 && i + 1 < len && text.charCodeAt(i + 1) === 42) {
      const start = i;
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? limit : Math.min(end + 2, limit);
      addMark(out, M_COMMENT, start, i, visFrom, visTo);
      continue;
    }
    if (c === 64) { // @media, @keyframes
      const start = i;
      i++;
      while (i < len && (isWordChar(text.charCodeAt(i)) || text.charCodeAt(i) === 45)) i++;
      addMark(out, M_KEYWORD, start, i, visFrom, visTo);
      continue;
    }
    if (c === 35 && i + 1 < len && /[0-9a-fA-F]/.test(text[i + 1])) {
      const start = i;
      i++;
      while (i < len && /[0-9a-fA-F]/.test(text[i])) i++;
      addMark(out, M_NUMBER, start, i, visFrom, visTo);
      continue;
    }
    if (isDigit(c)) {
      const start = i;
      i++;
      while (
        i < len &&
        (isDigit(text.charCodeAt(i)) ||
          text.charCodeAt(i) === 46 ||
          text.charCodeAt(i) === 37 ||
          (text.charCodeAt(i) >= 97 && text.charCodeAt(i) <= 122))
      ) {
        i++;
      }
      addMark(out, M_NUMBER, start, i, visFrom, visTo);
      continue;
    }
    if (isWordStart(c) || c === 45) {
      const start = i;
      i++;
      while (i < len && (isWordChar(text.charCodeAt(i)) || text.charCodeAt(i) === 45)) i++;
      if (followedByColon(text, i)) {
        addMark(out, M_PROP, start, i, visFrom, visTo);
      } else if (i < len && text.charCodeAt(i) === 40) {
        addMark(out, M_FUNC, start, i, visFrom, visTo);
      }
      continue;
    }
    i++;
  }
}

/**
 * Fast HTML viewport tokenizer.
 * @param {string} text
 * @param {number} scanFrom
 * @param {number} visFrom
 * @param {number} visTo
 * @param {number} state
 * @param {import("@codemirror/state").Range<Decoration>[]} out
 */
function tokenizeHtml(text, scanFrom, visFrom, visTo, state, out) {
  let i = scanFrom;
  const len = text.length;
  const limit = Math.min(visTo, len);

  while (i < limit) {
    if (
      state === LEX_HTML_COMMENT ||
      state === LEX_HTML_COMMENT_D1 ||
      state === LEX_HTML_COMMENT_D2
    ) {
      const start = i;
      while (i < limit) {
        const c = text.charCodeAt(i);
        if (state === LEX_HTML_COMMENT) {
          if (c === 45) state = LEX_HTML_COMMENT_D1;
        } else if (state === LEX_HTML_COMMENT_D1) {
          state = c === 45 ? LEX_HTML_COMMENT_D2 : LEX_HTML_COMMENT;
        } else {
          if (c === 62) {
            i++;
            state = LEX_NORMAL;
            break;
          }
          if (c !== 45) state = LEX_HTML_COMMENT;
        }
        i++;
      }
      addMark(out, M_COMMENT, start, i, visFrom, visTo);
      continue;
    }

    if (state === LEX_HTML_ATTR_DQ || state === LEX_HTML_ATTR_SQ) {
      const quote = state === LEX_HTML_ATTR_DQ ? 34 : 39;
      const start = i;
      const q = text.indexOf(quote === 34 ? '"' : "'", i);
      i = q < 0 ? limit : Math.min(q + 1, limit);
      addMark(out, M_STRING, start, i, visFrom, visTo);
      if (q >= 0 && q < limit) state = LEX_HTML_TAG;
      continue;
    }

    if (state === LEX_HTML_TAG) {
      const c = text.charCodeAt(i);
      if (c === 62) {
        state = LEX_NORMAL;
        i++;
        continue;
      }
      if (c === 34 || c === 39) {
        const start = i;
        const q = text.indexOf(c === 34 ? '"' : "'", i + 1);
        i = q < 0 ? limit : Math.min(q + 1, limit);
        addMark(out, M_STRING, start, i, visFrom, visTo);
        if (q < 0) state = c === 34 ? LEX_HTML_ATTR_DQ : LEX_HTML_ATTR_SQ;
        continue;
      }
      if (isWordStart(c)) {
        const start = i;
        i++;
        while (
          i < len &&
          (isWordChar(text.charCodeAt(i)) || text.charCodeAt(i) === 45 || text.charCodeAt(i) === 58)
        ) {
          i++;
        }
        addMark(out, M_KEYWORD, start, i, visFrom, visTo);
        continue;
      }
      i++;
      continue;
    }

    if (state === LEX_HTML_LT || state === LEX_HTML_LT_BANG || state === LEX_HTML_LT_BD) {
      state = LEX_HTML_TAG;
      continue;
    }

    // LEX_NORMAL
    const lt = text.indexOf("<", i);
    if (lt < 0 || lt >= limit) return;
    i = lt;
    if (text.startsWith("<!--", i)) {
      const start = i;
      const end = text.indexOf("-->", i + 4);
      i = end < 0 ? limit : Math.min(end + 3, limit);
      addMark(out, M_COMMENT, start, i, visFrom, visTo);
      if (end < 0) state = LEX_HTML_COMMENT;
      continue;
    }
    let j = i + 1;
    if (j < len && (text.charCodeAt(j) === 47 || text.charCodeAt(j) === 33 || text.charCodeAt(j) === 63)) {
      j++;
    }
    const nameStart = j;
    while (
      j < len &&
      (isWordChar(text.charCodeAt(j)) || text.charCodeAt(j) === 45 || text.charCodeAt(j) === 58)
    ) {
      j++;
    }
    if (j > nameStart) {
      addMark(out, M_TAG, nameStart, j, visFrom, visTo);
      state = LEX_HTML_TAG;
      i = j;
    } else {
      i++;
    }
  }
}

/**
 * Fast Markdown viewport tokenizer (headings, bullets, quotes, fences, links, inline code).
 * @param {string} text
 * @param {number} scanFrom
 * @param {number} visFrom
 * @param {number} visTo
 * @param {number} state
 * @param {import("@codemirror/state").Range<Decoration>[]} out
 */
function tokenizeMarkdown(text, scanFrom, visFrom, visTo, state, out) {
  let i = scanFrom;
  const len = text.length;
  const limit = Math.min(visTo, len);

  while (i < limit) {
    const nl = text.indexOf("\n", i);
    const lineEnd = nl < 0 ? len : nl;
    const atBol =
      state === LEX_MD_BOL ||
      state === LEX_MD_FENCE_BT_BOL ||
      state === LEX_MD_FENCE_TL_BOL;
    const inBt = state === LEX_MD_FENCE_BT_BOL || state === LEX_MD_FENCE_BT_MID;
    const inTl = state === LEX_MD_FENCE_TL_BOL || state === LEX_MD_FENCE_TL_MID;

    if (atBol) {
      const line = text.slice(i, Math.min(lineEnd, i + 512));
      const fenceBt = /^\s{0,3}```/.exec(line);
      const fenceTl = /^\s{0,3}~~~/.exec(line);
      if (fenceBt && !inTl) {
        addMark(out, M_MONO, i, lineEnd, visFrom, visTo);
        state = inBt ? LEX_MD_BOL : LEX_MD_FENCE_BT_BOL;
        i = nl < 0 ? limit : nl + 1;
        continue;
      }
      if (fenceTl && !inBt) {
        addMark(out, M_MONO, i, lineEnd, visFrom, visTo);
        state = inTl ? LEX_MD_BOL : LEX_MD_FENCE_TL_BOL;
        i = nl < 0 ? limit : nl + 1;
        continue;
      }
    }

    if (inBt || inTl) {
      addMark(out, M_MONO, i, lineEnd, visFrom, visTo);
      state = inBt ? LEX_MD_FENCE_BT_BOL : LEX_MD_FENCE_TL_BOL;
      i = nl < 0 ? limit : nl + 1;
      continue;
    }

    if (lineEnd > visFrom && i < visTo) {
      const slice = text.slice(i, lineEnd);
      if (atBol) {
        const heading = /^(#{1,6})\s/.exec(slice);
        if (heading) {
          const hashes = heading[1].length;
          addMark(out, hashes === 1 ? M_HEADING1 : M_HEADING_MARK, i, i + hashes, visFrom, visTo);
          addMark(out, M_HEADING, i + hashes + 1, lineEnd, visFrom, visTo);
        } else if (/^\s*>/.test(slice)) {
          const gt = slice.indexOf(">");
          addMark(out, M_BULLET, i + gt, i + gt + 1, visFrom, visTo);
          addMark(out, M_STRING, i + gt + 1, lineEnd, visFrom, visTo);
        } else {
          const bullet = /^(\s*)([-*+])\s/.exec(slice);
          if (bullet) {
            const bPos = i + bullet[1].length;
            addMark(out, M_BULLET, bPos, bPos + 1, visFrom, visTo);
          } else {
            const num = /^(\s*)(\d+\.)\s/.exec(slice);
            if (num) {
              const nPos = i + num[1].length;
              addMark(out, M_STRING, nPos, nPos + num[2].length, visFrom, visTo);
            }
          }
        }
      }

      // Inline backticks and URLs on this line.
      let pos = 0;
      while (pos < slice.length) {
        const bt = slice.indexOf("`", pos);
        if (bt < 0) break;
        const close = slice.indexOf("`", bt + 1);
        if (close < 0) break;
        addMark(out, M_MONO, i + bt, i + close + 1, visFrom, visTo);
        pos = close + 1;
      }
      const urlRe = /https?:\/\/[^\s)<>"]+/g;
      let m;
      while ((m = urlRe.exec(slice)) !== null) {
        addMark(out, M_FUNC, i + m.index, i + m.index + m[0].length, visFrom, visTo);
      }
    }

    state = LEX_MD_BOL;
    i = nl < 0 ? limit : nl + 1;
  }
}

/**
 * CM6 ViewPlugin that highlights only `view.visibleRanges` using per-4-KiB
 * lexical checkpoints inside the active large-file window.
 */
const largeHighlightPlugin = ViewPlugin.fromClass(
  class {
    /** @param {EditorView} view */
    constructor(view) {
      /** @type {number[]} checkpoints[k] = lexical state at offset k * CHECKPOINT_STEP */
      this.checkpoints = [];
      this.lastLang = "";
      this.lastStartState = LEX_NORMAL;
      this.decorations = this.build(view);
    }

    /** @param {import("@codemirror/view").ViewUpdate} update */
    update(update) {
      const cfg = update.state.field(highlightConfigField);
      const family = normalizeLexLang(cfg.lang);
      const configChanged =
        family !== this.lastLang || cfg.startLexState !== this.lastStartState;

      if (configChanged) {
        this.checkpoints.length = 0;
      } else if (update.docChanged) {
        let minChanged = update.state.doc.length;
        update.changes.iterChangedRanges((fromA) => {
          if (fromA < minChanged) minChanged = fromA;
        });
        const keep = Math.max(1, Math.floor(minChanged / CHECKPOINT_STEP) + 1);
        if (keep < this.checkpoints.length) this.checkpoints.length = keep;
      }

      if (configChanged || update.docChanged || update.viewportChanged) {
        this.decorations = this.build(update.view);
      }
    }

    /**
     * Compute or read cached lexical state at `offset` (aligned to checkpoint <= offset).
     * @param {string} family
     * @param {string} text
     * @param {number} startState
     * @param {number} offset
     * @returns {{ pos: number, state: number }}
     */
    stateBefore(family, text, startState, offset) {
      if (this.checkpoints.length === 0) {
        this.checkpoints.push(startState);
      }
      const targetIdx = Math.floor(offset / CHECKPOINT_STEP);
      while (this.checkpoints.length <= targetIdx) {
        const idx = this.checkpoints.length - 1;
        const from = idx * CHECKPOINT_STEP;
        const to = Math.min(text.length, from + CHECKPOINT_STEP);
        const next = advanceLexState(family, this.checkpoints[idx], text, from, to);
        this.checkpoints.push(next);
      }
      return {
        pos: targetIdx * CHECKPOINT_STEP,
        state: this.checkpoints[targetIdx],
      };
    }

    /** @param {EditorView} view */
    build(view) {
      const cfg = view.state.field(highlightConfigField);
      const family = normalizeLexLang(cfg.lang);
      this.lastLang = family;
      this.lastStartState = cfg.startLexState;
      if (!family || view.state.doc.length === 0) return Decoration.none;

      const text = view.state.doc.toString();
      /** @type {import("@codemirror/state").Range<Decoration>[]} */
      const ranges = [];

      for (const vr of view.visibleRanges) {
        if (vr.to <= vr.from) continue;
        // Snap scan start backward slightly when vr.from splits a word, number,
        // or Markdown line prefix so wrapped long lines never lose edge colors.
        let targetStart = vr.from;
        if (family === "markdown") {
          targetStart = view.state.doc.lineAt(vr.from).from;
        } else if (targetStart > 0) {
          const floor = Math.max(0, targetStart - 64);
          while (targetStart > floor) {
            const prev = text.charCodeAt(targetStart - 1);
            if (isWordChar(prev) || prev === 45 || prev === 46 || prev === 47 || prev === 60 || prev === 64) {
              targetStart--;
            } else {
              break;
            }
          }
        }
        const cp = this.stateBefore(family, text, cfg.startLexState, targetStart);
        let scanFrom = cp.pos;
        let scanState = cp.state;
        if (targetStart > scanFrom) {
          scanState = advanceLexState(family, scanState, text, scanFrom, targetStart);
          scanFrom = targetStart;
        }
        tokenizeRange(family, text, scanFrom, vr.from, vr.to, scanState, ranges);
      }

      if (ranges.length === 0) return Decoration.none;
      ranges.sort((a, b) => a.from - b.from || a.to - b.to);
      return Decoration.set(ranges, true);
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

/**
 * Bundle all CodeMirror extensions needed for large-file viewport highlighting.
 * @param {string} lang
 * @param {number} startLexState
 */
export function largeHighlightExtensions(lang = "plain", startLexState = LEX_NORMAL) {
  return [
    highlightConfigField.init(() => ({ lang, startLexState })),
    largeHighlightPlugin,
    largeHighlightTheme,
  ];
}
