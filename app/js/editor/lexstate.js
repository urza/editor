// @ts-check
// Shared single-byte lexical state scanner for large-file viewport highlighting.
//
// Zero CodeMirror imports so both `largehighlight.js` (main thread) and
// `largefile.worker.js` (Web Worker) use the exact same state encoding.
// `src-tauri/src/bigfile_lang.rs` mirrors every constant and transition
// byte-for-byte so desktop Rust and Worker sessions produce identical states.
//
// All state delimiters are pure ASCII (< 0x80), so scanning UTF-8 bytes in Rust
// and UTF-16 code units in JS always lands on the exact same state at every
// character boundary.

export const LEX_NORMAL = 0;
export const LEX_DQ_STRING = 1;       // "..." (0x80 = previous char was \)
export const LEX_SQ_STRING = 2;       // '...' (0x80 = previous char was \)
export const LEX_TEMPLATE = 3;        // `...` (0x80 = previous char was \)
export const LEX_BLOCK_COMMENT = 4;   // /* ... */ (0x80 = previous char was *)
export const LEX_LINE_COMMENT = 5;    // // ... until \n
export const LEX_CS_VERBATIM = 6;     // @"..." (0x80 = saw " that may double)
export const LEX_HTML_COMMENT = 7;    // <!-- ... -->
export const LEX_HTML_COMMENT_D1 = 8; // saw - inside HTML comment
export const LEX_HTML_COMMENT_D2 = 9; // saw -- inside HTML comment
export const LEX_HTML_TAG = 10;       // inside <...>
export const LEX_HTML_ATTR_DQ = 11;   // inside <... attr="...">
export const LEX_HTML_ATTR_SQ = 12;   // inside <... attr='...'>
export const LEX_SLASH = 15;          // saw / in normal mode
export const LEX_HTML_LT = 16;        // saw < in HTML text
export const LEX_HTML_LT_BANG = 17;   // saw <! in HTML text
export const LEX_HTML_LT_BD = 18;     // saw <!- in HTML text
export const LEX_CS_AT = 19;          // saw @ in C# normal mode

// Markdown states: 0 is start-of-line in normal text so every language starts
// at state 0 at byte 0.
export const LEX_MD_BOL = 0;
export const LEX_MD_MID = 20;
export const LEX_MD_FENCE_BT_BOL = 21;
export const LEX_MD_FENCE_BT_MID = 22;
export const LEX_MD_FENCE_TL_BOL = 23;
export const LEX_MD_FENCE_TL_MID = 24;

export const LEX_ESCAPED = 0x80;

/**
 * Collapse vrtti language ids into the lexical family used by the state scanner.
 * Returns `""` for `"plain"` or unknown ids (meaning no scanning needed).
 * @param {string | null | undefined} lang
 * @returns {"" | "json" | "js" | "css" | "html" | "csharp" | "markdown"}
 */
export function normalizeLexLang(lang) {
  switch (lang) {
    case "json":
      return "json";
    case "javascript":
    case "jsx":
    case "typescript":
    case "tsx":
      return "js";
    case "css":
      return "css";
    case "html":
      return "html";
    case "csharp":
      return "csharp";
    case "markdown":
      return "markdown";
    default:
      return "";
  }
}

/**
 * Advance a 1-byte lexical state across `text[from..to]`.
 * @param {string} lang Language id or normalized family.
 * @param {number} state Starting 1-byte lexical state.
 * @param {string} text Input text chunk.
 * @param {number} [from]
 * @param {number} [to]
 * @returns {number}
 */
export function advanceLexState(lang, state, text, from = 0, to = text.length) {
  const family = normalizeLexLang(lang) || (lang === "js" ? "js" : "");
  if (!family || from >= to) return state;
  if (family === "json") return advanceJson(state, text, from, to);
  if (family === "js") return advanceJs(state, text, from, to);
  if (family === "css") return advanceCss(state, text, from, to);
  if (family === "csharp") return advanceCSharp(state, text, from, to);
  if (family === "html") return advanceHtml(state, text, from, to);
  if (family === "markdown") return advanceMarkdown(state, text, from, to);
  return LEX_NORMAL;
}

/** @param {number} state @param {string} text @param {number} from @param {number} to */
function advanceJson(state, text, from, to) {
  let i = from;
  while (i < to) {
    const mode = state & 0x7f;
    if (mode === LEX_NORMAL) {
      while (i < to) {
        const c = text.charCodeAt(i);
        if (c === 34) { // "
          state = LEX_DQ_STRING;
          i++;
          break;
        }
        if (c === 47) { // /
          state = LEX_SLASH;
          i++;
          break;
        }
        i++;
      }
    } else if (mode === LEX_DQ_STRING) {
      if (state & LEX_ESCAPED) {
        // Unescaped newline resets malformed JSON strings so one missing quote
        // cannot invert colors across the rest of a 57 MB multi-line file.
        state = text.charCodeAt(i) === 10 ? LEX_NORMAL : LEX_DQ_STRING;
        i++;
        continue;
      }
      while (i < to) {
        const c = text.charCodeAt(i);
        if (c === 92) { // \
          if (i + 1 < to) {
            if (text.charCodeAt(i + 1) === 10) {
              state = LEX_NORMAL;
              i += 2;
              break;
            }
            i += 2;
            continue;
          }
          state = LEX_DQ_STRING | LEX_ESCAPED;
          i++;
          break;
        }
        if (c === 34 || c === 10) { // " or \n
          state = LEX_NORMAL;
          i++;
          break;
        }
        i++;
      }
    } else if (mode === LEX_SLASH) {
      const c = text.charCodeAt(i);
      if (c === 47) {
        state = LEX_LINE_COMMENT;
        i++;
      } else if (c === 42) {
        state = LEX_BLOCK_COMMENT;
        i++;
      } else {
        state = LEX_NORMAL;
      }
    } else if (mode === LEX_LINE_COMMENT) {
      const nl = text.indexOf("\n", i);
      if (nl < 0 || nl >= to) return LEX_LINE_COMMENT;
      state = LEX_NORMAL;
      i = nl + 1;
    } else if (mode === LEX_BLOCK_COMMENT) {
      [state, i] = advanceBlockComment(state, text, i, to);
    } else {
      state = LEX_NORMAL;
    }
  }
  return state;
}

/**
 * Helper for scanning `/* ... * /` with exact `nextIndex`.
 * @param {number} state
 * @param {string} text
 * @param {number} i
 * @param {number} to
 * @returns {[number, number]} [nextState, nextIndex]
 */
function advanceBlockComment(state, text, i, to) {
  if (state & LEX_ESCAPED) {
    const c = text.charCodeAt(i);
    if (c === 47) return [LEX_NORMAL, i + 1];
    if (c === 42) return [LEX_BLOCK_COMMENT | LEX_ESCAPED, i + 1];
    state = LEX_BLOCK_COMMENT;
    i++;
  }
  while (i < to) {
    const star = text.indexOf("*", i);
    if (star < 0 || star >= to) return [LEX_BLOCK_COMMENT, to];
    if (star + 1 >= to) return [LEX_BLOCK_COMMENT | LEX_ESCAPED, to];
    if (text.charCodeAt(star + 1) === 47) return [LEX_NORMAL, star + 2];
    i = star + 1;
  }
  return [LEX_BLOCK_COMMENT, to];
}

/** @param {number} state @param {string} text @param {number} from @param {number} to */
function advanceJs(state, text, from, to) {
  let i = from;
  while (i < to) {
    const mode = state & 0x7f;
    if (mode === LEX_NORMAL) {
      while (i < to) {
        const c = text.charCodeAt(i);
        if (c === 34) {
          state = LEX_DQ_STRING;
          i++;
          break;
        }
        if (c === 39) {
          state = LEX_SQ_STRING;
          i++;
          break;
        }
        if (c === 96) {
          state = LEX_TEMPLATE;
          i++;
          break;
        }
        if (c === 47) {
          state = LEX_SLASH;
          i++;
          break;
        }
        i++;
      }
    } else if (mode === LEX_DQ_STRING || mode === LEX_SQ_STRING) {
      const quote = mode === LEX_DQ_STRING ? 34 : 39;
      if (state & LEX_ESCAPED) {
        state = mode;
        i++;
        continue;
      }
      while (i < to) {
        const c = text.charCodeAt(i);
        if (c === 92) {
          if (i + 1 < to) {
            i += 2;
            continue;
          }
          state = mode | LEX_ESCAPED;
          i++;
          break;
        }
        if (c === quote || c === 10) {
          state = LEX_NORMAL;
          i++;
          break;
        }
        i++;
      }
    } else if (mode === LEX_TEMPLATE) {
      if (state & LEX_ESCAPED) {
        state = LEX_TEMPLATE;
        i++;
        continue;
      }
      while (i < to) {
        const c = text.charCodeAt(i);
        if (c === 92) {
          if (i + 1 < to) {
            i += 2;
            continue;
          }
          state = LEX_TEMPLATE | LEX_ESCAPED;
          i++;
          break;
        }
        if (c === 96) {
          state = LEX_NORMAL;
          i++;
          break;
        }
        i++;
      }
    } else if (mode === LEX_SLASH) {
      const c = text.charCodeAt(i);
      if (c === 47) {
        state = LEX_LINE_COMMENT;
        i++;
      } else if (c === 42) {
        state = LEX_BLOCK_COMMENT;
        i++;
      } else {
        state = LEX_NORMAL;
      }
    } else if (mode === LEX_LINE_COMMENT) {
      const nl = text.indexOf("\n", i);
      if (nl < 0 || nl >= to) return LEX_LINE_COMMENT;
      state = LEX_NORMAL;
      i = nl + 1;
    } else if (mode === LEX_BLOCK_COMMENT) {
      [state, i] = advanceBlockComment(state, text, i, to);
    } else {
      state = LEX_NORMAL;
    }
  }
  return state;
}

/** @param {number} state @param {string} text @param {number} from @param {number} to */
function advanceCss(state, text, from, to) {
  let i = from;
  while (i < to) {
    const mode = state & 0x7f;
    if (mode === LEX_NORMAL) {
      while (i < to) {
        const c = text.charCodeAt(i);
        if (c === 34) {
          state = LEX_DQ_STRING;
          i++;
          break;
        }
        if (c === 39) {
          state = LEX_SQ_STRING;
          i++;
          break;
        }
        if (c === 47) {
          state = LEX_SLASH;
          i++;
          break;
        }
        i++;
      }
    } else if (mode === LEX_DQ_STRING || mode === LEX_SQ_STRING) {
      const quote = mode === LEX_DQ_STRING ? 34 : 39;
      if (state & LEX_ESCAPED) {
        state = mode;
        i++;
        continue;
      }
      while (i < to) {
        const c = text.charCodeAt(i);
        if (c === 92) {
          if (i + 1 < to) {
            i += 2;
            continue;
          }
          state = mode | LEX_ESCAPED;
          i++;
          break;
        }
        if (c === quote || c === 10) {
          state = LEX_NORMAL;
          i++;
          break;
        }
        i++;
      }
    } else if (mode === LEX_SLASH) {
      if (text.charCodeAt(i) === 42) {
        state = LEX_BLOCK_COMMENT;
        i++;
      } else {
        state = LEX_NORMAL;
      }
    } else if (mode === LEX_BLOCK_COMMENT) {
      [state, i] = advanceBlockComment(state, text, i, to);
    } else {
      state = LEX_NORMAL;
    }
  }
  return state;
}

/** @param {number} state @param {string} text @param {number} from @param {number} to */
function advanceCSharp(state, text, from, to) {
  let i = from;
  while (i < to) {
    const mode = state & 0x7f;
    if (mode === LEX_NORMAL) {
      while (i < to) {
        const c = text.charCodeAt(i);
        if (c === 64) { // @
          state = LEX_CS_AT;
          i++;
          break;
        }
        if (c === 34) {
          state = LEX_DQ_STRING;
          i++;
          break;
        }
        if (c === 39) {
          state = LEX_SQ_STRING;
          i++;
          break;
        }
        if (c === 47) {
          state = LEX_SLASH;
          i++;
          break;
        }
        i++;
      }
    } else if (mode === LEX_CS_AT) {
      if (text.charCodeAt(i) === 34) {
        state = LEX_CS_VERBATIM;
        i++;
      } else {
        state = LEX_NORMAL;
      }
    } else if (mode === LEX_CS_VERBATIM) {
      if (state & LEX_ESCAPED) {
        if (text.charCodeAt(i) === 34) {
          state = LEX_CS_VERBATIM;
          i++;
        } else {
          state = LEX_NORMAL;
        }
        continue;
      }
      while (i < to) {
        const q = text.indexOf('"', i);
        if (q < 0 || q >= to) return LEX_CS_VERBATIM;
        if (q + 1 >= to) return LEX_CS_VERBATIM | LEX_ESCAPED;
        if (text.charCodeAt(q + 1) === 34) {
          i = q + 2;
          continue;
        }
        state = LEX_NORMAL;
        i = q + 1;
        break;
      }
    } else if (mode === LEX_DQ_STRING || mode === LEX_SQ_STRING) {
      const quote = mode === LEX_DQ_STRING ? 34 : 39;
      if (state & LEX_ESCAPED) {
        state = mode;
        i++;
        continue;
      }
      while (i < to) {
        const c = text.charCodeAt(i);
        if (c === 92) {
          if (i + 1 < to) {
            i += 2;
            continue;
          }
          state = mode | LEX_ESCAPED;
          i++;
          break;
        }
        if (c === quote || c === 10) {
          state = LEX_NORMAL;
          i++;
          break;
        }
        i++;
      }
    } else if (mode === LEX_SLASH) {
      const c = text.charCodeAt(i);
      if (c === 47) {
        state = LEX_LINE_COMMENT;
        i++;
      } else if (c === 42) {
        state = LEX_BLOCK_COMMENT;
        i++;
      } else {
        state = LEX_NORMAL;
      }
    } else if (mode === LEX_LINE_COMMENT) {
      const nl = text.indexOf("\n", i);
      if (nl < 0 || nl >= to) return LEX_LINE_COMMENT;
      state = LEX_NORMAL;
      i = nl + 1;
    } else if (mode === LEX_BLOCK_COMMENT) {
      [state, i] = advanceBlockComment(state, text, i, to);
    } else {
      state = LEX_NORMAL;
    }
  }
  return state;
}

/** @param {number} state @param {string} text @param {number} from @param {number} to */
function advanceHtml(state, text, from, to) {
  let i = from;
  while (i < to) {
    if (state === LEX_NORMAL) {
      const lt = text.indexOf("<", i);
      if (lt < 0 || lt >= to) return LEX_NORMAL;
      state = LEX_HTML_LT;
      i = lt + 1;
    } else if (state === LEX_HTML_LT) {
      const c = text.charCodeAt(i);
      if (c === 33) { // !
        state = LEX_HTML_LT_BANG;
        i++;
      } else if (
        c === 47 || // /
        c === 63 || // ?
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122)
      ) {
        state = LEX_HTML_TAG;
        i++;
      } else if (c === 62) {
        state = LEX_NORMAL;
        i++;
      } else {
        state = LEX_NORMAL;
      }
    } else if (state === LEX_HTML_LT_BANG) {
      const c = text.charCodeAt(i);
      if (c === 45) { // -
        state = LEX_HTML_LT_BD;
        i++;
      } else if (c === 62) {
        state = LEX_NORMAL;
        i++;
      } else {
        state = LEX_HTML_TAG;
        i++;
      }
    } else if (state === LEX_HTML_LT_BD) {
      const c = text.charCodeAt(i);
      if (c === 45) { // -
        state = LEX_HTML_COMMENT;
        i++;
      } else if (c === 62) {
        state = LEX_NORMAL;
        i++;
      } else {
        state = LEX_HTML_TAG;
        i++;
      }
    } else if (state === LEX_HTML_COMMENT) {
      const dash = text.indexOf("-", i);
      if (dash < 0 || dash >= to) return LEX_HTML_COMMENT;
      state = LEX_HTML_COMMENT_D1;
      i = dash + 1;
    } else if (state === LEX_HTML_COMMENT_D1) {
      const c = text.charCodeAt(i);
      state = c === 45 ? LEX_HTML_COMMENT_D2 : LEX_HTML_COMMENT;
      i++;
    } else if (state === LEX_HTML_COMMENT_D2) {
      const c = text.charCodeAt(i);
      if (c === 62) { // >
        state = LEX_NORMAL;
      } else if (c !== 45) {
        state = LEX_HTML_COMMENT;
      }
      i++;
    } else if (state === LEX_HTML_TAG) {
      while (i < to) {
        const c = text.charCodeAt(i);
        if (c === 62) { // >
          state = LEX_NORMAL;
          i++;
          break;
        }
        if (c === 34) {
          state = LEX_HTML_ATTR_DQ;
          i++;
          break;
        }
        if (c === 39) {
          state = LEX_HTML_ATTR_SQ;
          i++;
          break;
        }
        i++;
      }
    } else if (state === LEX_HTML_ATTR_DQ) {
      const q = text.indexOf('"', i);
      if (q < 0 || q >= to) return LEX_HTML_ATTR_DQ;
      state = LEX_HTML_TAG;
      i = q + 1;
    } else if (state === LEX_HTML_ATTR_SQ) {
      const q = text.indexOf("'", i);
      if (q < 0 || q >= to) return LEX_HTML_ATTR_SQ;
      state = LEX_HTML_TAG;
      i = q + 1;
    } else {
      state = LEX_NORMAL;
    }
  }
  return state;
}

/** @param {number} state @param {string} text @param {number} from @param {number} to */
function advanceMarkdown(state, text, from, to) {
  let i = from;
  while (i < to) {
    if (state === LEX_MD_BOL || state === LEX_MD_FENCE_BT_BOL || state === LEX_MD_FENCE_TL_BOL) {
      let j = i;
      let spaces = 0;
      while (j < to && text.charCodeAt(j) === 32 && spaces < 3) {
        j++;
        spaces++;
      }
      if (j + 2 < to) {
        const c = text.charCodeAt(j);
        if (c === 96 && text.charCodeAt(j + 1) === 96 && text.charCodeAt(j + 2) === 96) {
          if (state === LEX_MD_BOL) state = LEX_MD_FENCE_BT_MID;
          else if (state === LEX_MD_FENCE_BT_BOL) state = LEX_MD_MID;
          else state = LEX_MD_FENCE_TL_MID;
          i = j + 3;
          continue;
        }
        if (c === 126 && text.charCodeAt(j + 1) === 126 && text.charCodeAt(j + 2) === 126) {
          if (state === LEX_MD_BOL) state = LEX_MD_FENCE_TL_MID;
          else if (state === LEX_MD_FENCE_TL_BOL) state = LEX_MD_MID;
          else state = LEX_MD_FENCE_BT_MID;
          i = j + 3;
          continue;
        }
      }
      // Move to mid-line state and jump straight to next newline.
      if (state === LEX_MD_BOL) state = LEX_MD_MID;
      else if (state === LEX_MD_FENCE_BT_BOL) state = LEX_MD_FENCE_BT_MID;
      else state = LEX_MD_FENCE_TL_MID;
      const nl = text.indexOf("\n", i);
      if (nl < 0 || nl >= to) return state;
      if (state === LEX_MD_MID) state = LEX_MD_BOL;
      else if (state === LEX_MD_FENCE_BT_MID) state = LEX_MD_FENCE_BT_BOL;
      else state = LEX_MD_FENCE_TL_BOL;
      i = nl + 1;
    } else {
      const nl = text.indexOf("\n", i);
      if (nl < 0 || nl >= to) return state;
      if (state === LEX_MD_MID) state = LEX_MD_BOL;
      else if (state === LEX_MD_FENCE_BT_MID) state = LEX_MD_FENCE_BT_BOL;
      else state = LEX_MD_FENCE_TL_BOL;
      i = nl + 1;
    }
  }
  return state;
}
