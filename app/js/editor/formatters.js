// @ts-check
// Built-in streaming token formatters for vrtti's code languages.
//
// Zero external dependencies and zero CodeMirror imports so both normal notes
// (`editor.js`) and the large-file Web Worker (`largefile.worker.js`) run the
// exact same formatting rules. `src-tauri/src/bigfile_lang.rs` mirrors the same
// algorithms natively in Rust for desktop shell large files.
//
// Every formatter indents with "\t" (matching vrtti's indentUnit) and writes
// "\n" line breaks (CRLF disk files restore "\r\n" on save).

const MAX_INDENT_DEPTH = 256;
const EMIT_FLUSH_CHARS = 64 * 1024;

/** Precomputed tab strings so indentation stays allocation-free. */
const TAB_CACHE = Array.from({ length: 65 }, (_, i) => "\t".repeat(i));

/** @param {number} depth */
function indentOf(depth) {
  const d = depth < 0 ? 0 : depth > MAX_INDENT_DEPTH ? MAX_INDENT_DEPTH : depth;
  return d < TAB_CACHE.length ? TAB_CACHE[d] : "\t".repeat(d);
}

/**
 * Languages supported by the built-in formatter (`Ctrl+K, Ctrl+D`).
 * Markdown and plain text intentionally stay untouched.
 * @param {string | null | undefined} lang
 */
export function isFormattableLang(lang) {
  switch (lang) {
    case "json":
    case "javascript":
    case "jsx":
    case "typescript":
    case "tsx":
    case "css":
    case "html":
    case "csharp":
      return true;
    default:
      return false;
  }
}

/**
 * Format an entire string synchronously (used for regular CodeMirror notes).
 * Returns the original string untouched for non-formattable modes.
 * @param {string} lang
 * @param {string} text
 * @returns {string}
 */
export function formatText(lang, text) {
  if (!text || !isFormattableLang(lang)) return text;
  /** @type {string[]} */
  const parts = [];
  const fmt = createStreamFormatter(lang, (chunk) => {
    if (chunk) parts.push(chunk);
  });
  if (!fmt) return text;
  fmt.push(text);
  fmt.finish();
  return parts.join("");
}

/**
 * Create a single-pass streaming formatter that feeds formatted slices to `emit`.
 * @param {string} lang
 * @param {(chunk: string) => void} emit
 * @returns {{ push: (chunk: string) => void, finish: () => void } | null}
 */
export function createStreamFormatter(lang, emit) {
  switch (lang) {
    case "json":
      return createJsonFormatter(emit);
    case "css":
      return createCssFormatter(emit);
    case "html":
      return createHtmlFormatter(emit);
    case "javascript":
    case "jsx":
    case "typescript":
    case "tsx":
    case "csharp":
      return createCLikeFormatter(lang, emit);
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Buffered chunk emitter helper
// ---------------------------------------------------------------------------

/** @param {(chunk: string) => void} emit */
function makeWriter(emit) {
  let buf = "";
  return {
    /** @param {string} s */
    write(s) {
      buf += s;
      if (buf.length >= EMIT_FLUSH_CHARS) {
        emit(buf);
        buf = "";
      }
    },
    flush() {
      if (buf.length > 0) {
        emit(buf);
        buf = "";
      }
    },
  };
}

// ---------------------------------------------------------------------------
// JSON / JSONC streaming formatter
// ---------------------------------------------------------------------------

// Mode constants for JsonFormatter.
const J_NORMAL = 0;
const J_STRING = 1;
const J_STRING_ESC = 2;
const J_SLASH = 3;
const J_LINE_COMMENT = 4;
const J_BLOCK_COMMENT = 5;
const J_BLOCK_STAR = 6;

/**
 * Single-pass streaming JSON/JSONC formatter.
 * Preserves string contents, key order, and numeric precision byte-for-byte,
 * keeps empty `{}` and `[]` on one line, and recovers gracefully on comments,
 * trailing commas, or malformed tokens without losing characters.
 * @param {(chunk: string) => void} emit
 */
function createJsonFormatter(emit) {
  const out = makeWriter(emit);
  let mode = J_NORMAL;
  let depth = 0;
  /** 0 = none, 123 = '{', 91 = '[' */
  let pendingOpen = 0;
  let needNewline = false;
  let sawNewline = false;
  let sawSpace = false;
  let lastWasAtom = false;

  /** Emit any deferred line break before starting a value, key, or opener. */
  function beforeToken() {
    if (pendingOpen !== 0) {
      depth++;
      out.write("\n" + indentOf(depth));
      pendingOpen = 0;
      needNewline = false;
      sawSpace = false;
      sawNewline = false;
      lastWasAtom = false;
    } else if (needNewline) {
      out.write("\n" + indentOf(depth));
      needNewline = false;
      sawSpace = false;
      sawNewline = false;
      lastWasAtom = false;
    }
  }

  /** @param {number} closeCode 125 ('}') or 93 (']') */
  function emitCloser(closeCode) {
    const ch = closeCode === 125 ? "}" : "]";
    if (
      (pendingOpen === 123 && closeCode === 125) ||
      (pendingOpen === 91 && closeCode === 93)
    ) {
      // Empty `{}` or `[]` stays compact on one line.
      out.write(ch);
      pendingOpen = 0;
    } else {
      if (pendingOpen !== 0) {
        // Mismatched closer right after opener (malformed JSON): flush opener.
        depth++;
        pendingOpen = 0;
      }
      if (depth > 0) depth--;
      out.write("\n" + indentOf(depth) + ch);
    }
    needNewline = false;
    sawSpace = false;
    sawNewline = false;
    lastWasAtom = false;
  }

  /** @param {string} chunk */
  function push(chunk) {
    const len = chunk.length;
    let i = 0;
    while (i < len) {
      if (mode === J_STRING) {
        const start = i;
        while (i < len) {
          const c = chunk.charCodeAt(i);
          if (c === 92) { // \
            if (i + 1 < len) {
              i += 2;
              continue;
            }
            out.write(chunk.slice(start, len));
            mode = J_STRING_ESC;
            i = len;
            break;
          }
          if (c === 34) { // "
            out.write(chunk.slice(start, i + 1));
            mode = J_NORMAL;
            lastWasAtom = true;
            i++;
            break;
          }
          i++;
        }
        if (mode === J_STRING && start < len) {
          out.write(chunk.slice(start, len));
        }
        continue;
      }

      if (mode === J_STRING_ESC) {
        out.write(chunk[i]);
        mode = J_STRING;
        i++;
        continue;
      }

      if (mode === J_LINE_COMMENT) {
        const nl = chunk.indexOf("\n", i);
        if (nl < 0) {
          out.write(chunk.slice(i));
          return;
        }
        out.write(chunk.slice(i, nl));
        mode = J_NORMAL;
        needNewline = true;
        sawNewline = true;
        sawSpace = false;
        lastWasAtom = false;
        i = nl + 1;
        continue;
      }

      if (mode === J_BLOCK_COMMENT || mode === J_BLOCK_STAR) {
        const start = i;
        if (mode === J_BLOCK_STAR) {
          const c = chunk.charCodeAt(i);
          if (c === 47) { // /
            out.write("/");
            mode = J_NORMAL;
            i++;
            continue;
          }
          mode = c === 42 ? J_BLOCK_STAR : J_BLOCK_COMMENT;
          out.write(chunk[i]);
          i++;
          continue;
        }
        while (i < len) {
          const star = chunk.indexOf("*", i);
          if (star < 0) {
            out.write(chunk.slice(start, len));
            return;
          }
          if (star + 1 >= len) {
            out.write(chunk.slice(start, len));
            mode = J_BLOCK_STAR;
            return;
          }
          if (chunk.charCodeAt(star + 1) === 47) {
            out.write(chunk.slice(start, star + 2));
            mode = J_NORMAL;
            i = star + 2;
            break;
          }
          i = star + 1;
        }
        continue;
      }

      if (mode === J_SLASH) {
        const c = chunk.charCodeAt(i);
        if (c === 47) { // //
          if (needNewline && !sawNewline) {
            out.write(" //");
          } else {
            beforeToken();
            out.write("//");
          }
          mode = J_LINE_COMMENT;
          i++;
          continue;
        }
        if (c === 42) { // /*
          if (needNewline && !sawNewline) {
            out.write(" /*");
          } else {
            beforeToken();
            out.write("/*");
          }
          mode = J_BLOCK_COMMENT;
          i++;
          continue;
        }
        // Stray slash in malformed JSON: emit verbatim and reprocess char.
        beforeToken();
        out.write("/");
        mode = J_NORMAL;
        lastWasAtom = false;
        continue;
      }

      // J_NORMAL
      const c = chunk.charCodeAt(i);
      if (c === 32 || c === 9 || c === 13 || c === 10) {
        if (c === 10) sawNewline = true;
        sawSpace = true;
        i++;
        continue;
      }
      if (c === 34) { // "
        beforeToken();
        if (lastWasAtom && sawSpace) out.write(" ");
        out.write('"');
        mode = J_STRING;
        sawSpace = false;
        sawNewline = false;
        i++;
        continue;
      }
      if (c === 123 || c === 91) { // { or [
        beforeToken();
        out.write(c === 123 ? "{" : "[");
        pendingOpen = c;
        sawSpace = false;
        sawNewline = false;
        lastWasAtom = false;
        i++;
        continue;
      }
      if (c === 125 || c === 93) { // } or ]
        emitCloser(c);
        i++;
        continue;
      }
      if (c === 44) { // ,
        out.write(",");
        needNewline = true;
        sawSpace = false;
        sawNewline = false;
        lastWasAtom = false;
        i++;
        continue;
      }
      if (c === 58) { // :
        out.write(": ");
        sawSpace = false;
        sawNewline = false;
        lastWasAtom = false;
        i++;
        continue;
      }
      if (c === 47) { // /
        mode = J_SLASH;
        i++;
        continue;
      }

      // Number, boolean, null, or malformed bareword token: copy run verbatim.
      beforeToken();
      if (lastWasAtom && sawSpace) out.write(" ");
      const start = i;
      i++;
      while (i < len) {
        const ch = chunk.charCodeAt(i);
        if (
          ch === 32 ||
          ch === 9 ||
          ch === 10 ||
          ch === 13 ||
          ch === 34 ||
          ch === 44 ||
          ch === 58 ||
          ch === 91 ||
          ch === 93 ||
          ch === 123 ||
          ch === 125 ||
          ch === 47
        ) {
          break;
        }
        i++;
      }
      out.write(chunk.slice(start, i));
      sawSpace = false;
      sawNewline = false;
      lastWasAtom = true;
    }
  }

  function finish() {
    if (mode === J_SLASH) {
      beforeToken();
      out.write("/");
      mode = J_NORMAL;
    }
    out.flush();
  }

  return { push, finish };
}

// ---------------------------------------------------------------------------
// CSS streaming formatter
// ---------------------------------------------------------------------------

/**
 * Format CSS with `\t` indentation, selector/declaration line breaks, and
 * accurate `:` spacing (distinguishing `a:hover {` from `color: red;` by
 * buffering each short statement up to `{`, `;`, or `}`).
 * @param {(chunk: string) => void} emit
 */
function createCssFormatter(emit) {
  const out = makeWriter(emit);
  const NORMAL = 0;
  const DQ = 1;
  const SQ = 2;
  const COMMENT = 3;

  let mode = NORMAL;
  let escaped = false;
  let prevStar = false;
  let pendingSlash = false;
  let braceDepth = 0;
  let parenDepth = 0;
  let pendingOpen = false;
  let needLineBreak = false;
  let afterTopBlock = false;
  let hasOutput = false;
  let seg = "";

  /** Normalize whitespace in a buffered selector or declaration header. @param {string} s @param {boolean} isDecl */
  function formatSegment(s, isDecl) {
    // Collapse whitespace runs outside strings and comments.
    let res = "";
    let inQ = 0;
    let esc = false;
    let inC = false;
    let sp = false;
    let pDepth = 0;
    let formattedColon = false;

    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      const code = s.charCodeAt(i);
      if (inC) {
        res += ch;
        if (ch === "*" && s[i + 1] === "/") {
          res += "/";
          i++;
          inC = false;
        }
        continue;
      }
      if (inQ) {
        res += ch;
        if (esc) esc = false;
        else if (code === 92) esc = true;
        else if (code === inQ) inQ = 0;
        continue;
      }
      if (ch === "/" && s[i + 1] === "*") {
        if (sp && res.length > 0) res += " ";
        sp = false;
        res += "/*";
        i++;
        inC = true;
        continue;
      }
      if (code === 34 || code === 39) {
        if (sp && res.length > 0) res += " ";
        sp = false;
        inQ = code;
        res += ch;
        continue;
      }
      if (code === 32 || code === 9 || code === 10 || code === 13) {
        sp = true;
        continue;
      }
      if (ch === "(") {
        if (sp && res.length > 0 && !/[(,:\s]$/.test(res)) res += " ";
        sp = false;
        pDepth++;
        res += "(";
        continue;
      }
      if (ch === ")") {
        sp = false;
        if (pDepth > 0) pDepth--;
        res += ")";
        continue;
      }
      if (isDecl && !formattedColon && pDepth === 0 && ch === ":") {
        // Property separator (`color: red`), never pseudo-elements.
        res = res.trimEnd() + ": ";
        sp = false;
        formattedColon = true;
        continue;
      }
      if (ch === "," && pDepth === 0) {
        res = res.trimEnd() + ", ";
        sp = false;
        continue;
      }
      if (sp && res.length > 0 && !res.endsWith(" ") && !res.endsWith("(")) {
        res += " ";
      }
      sp = false;
      res += ch;
    }
    return res.trim();
  }

  /** Write line prefix before a new statement or block. */
  function startLine() {
    if (pendingOpen) {
      braceDepth++;
      out.write("\n" + indentOf(braceDepth));
      pendingOpen = false;
      needLineBreak = false;
      afterTopBlock = false;
    } else if (afterTopBlock) {
      out.write("\n\n" + indentOf(braceDepth));
      afterTopBlock = false;
      needLineBreak = false;
    } else if (needLineBreak) {
      out.write("\n" + indentOf(braceDepth));
      needLineBreak = false;
    } else if (hasOutput) {
      out.write("\n" + indentOf(braceDepth));
    }
  }

  /** @param {boolean} isDecl @param {string} suffix */
  function flushSegment(isDecl, suffix) {
    const trimmed = seg.trim();
    seg = "";
    if (!trimmed && !suffix) return;
    startLine();
    if (trimmed) {
      out.write(formatSegment(trimmed, isDecl));
      if (suffix === "{") out.write(" {");
      else if (suffix) out.write(suffix);
    } else if (suffix) {
      out.write(suffix);
    }
    hasOutput = true;
  }

  /** @param {string} chunk */
  function push(chunk) {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      const code = chunk.charCodeAt(i);

      if (mode === COMMENT) {
        seg += ch;
        if (prevStar && code === 47) {
          mode = NORMAL;
          prevStar = false;
          // Emit standalone top-level or between-statement comments cleanly.
          if (seg.trimStart().startsWith("/*")) {
            flushSegment(false, "");
            needLineBreak = true;
          }
        } else {
          prevStar = code === 42;
        }
        continue;
      }

      if (mode === DQ || mode === SQ) {
        seg += ch;
        if (escaped) {
          escaped = false;
        } else if (code === 92) {
          escaped = true;
        } else if ((mode === DQ && code === 34) || (mode === SQ && code === 39)) {
          mode = NORMAL;
        }
        continue;
      }

      if (pendingSlash) {
        pendingSlash = false;
        if (code === 42) {
          seg += "/*";
          mode = COMMENT;
          prevStar = false;
          continue;
        }
        seg += "/";
      }

      if (code === 47) {
        pendingSlash = true;
        continue;
      }
      if (code === 34) {
        seg += ch;
        mode = DQ;
        continue;
      }
      if (code === 39) {
        seg += ch;
        mode = SQ;
        continue;
      }
      if (code === 40) { // (
        parenDepth++;
        seg += ch;
        continue;
      }
      if (code === 41) { // )
        if (parenDepth > 0) parenDepth--;
        seg += ch;
        continue;
      }

      if (parenDepth === 0 && code === 123) { // {
        flushSegment(false, "{");
        pendingOpen = true;
        continue;
      }
      if (parenDepth === 0 && code === 125) { // }
        if (seg.trim()) {
          flushSegment(braceDepth > 0, "");
        } else {
          seg = "";
        }
        if (pendingOpen) {
          out.write("}");
          pendingOpen = false;
        } else {
          if (braceDepth > 0) braceDepth--;
          out.write("\n" + indentOf(braceDepth) + "}");
        }
        hasOutput = true;
        if (braceDepth === 0) afterTopBlock = true;
        else needLineBreak = true;
        continue;
      }
      if (parenDepth === 0 && code === 59) { // ;
        flushSegment(braceDepth > 0, ";");
        needLineBreak = true;
        continue;
      }
      if (parenDepth === 0 && braceDepth === 0 && code === 44) { // selector comma
        flushSegment(false, ",");
        needLineBreak = true;
        continue;
      }

      seg += ch;
      // Guard bounded memory on pathological inputs without delimiters.
      if (seg.length >= 4096) {
        flushSegment(false, "");
      }
    }
  }

  function finish() {
    if (pendingSlash) {
      seg += "/";
      pendingSlash = false;
    }
    if (seg.trim()) flushSegment(braceDepth > 0, "");
    out.flush();
  }

  return { push, finish };
}

// ---------------------------------------------------------------------------
// HTML streaming formatter
// ---------------------------------------------------------------------------

const HTML_VOID = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" ")
);
const HTML_INLINE = new Set(
  "a abbr b bdi bdo br cite code data dfn em i kbd mark q s samp small span strong sub sup time u var wbr".split(
    " "
  )
);
const HTML_RAW = new Set(["pre", "textarea", "script", "style"]);

/**
 * Streaming HTML formatter that indents block tags with `\t`, keeps inline tags
 * and short leaf elements on one line, and preserves `<pre>`, `<textarea>`,
 * `<script>`, `<style>`, and comments verbatim.
 * @param {(chunk: string) => void} emit
 */
function createHtmlFormatter(emit) {
  const out = makeWriter(emit);
  let carry = "";
  let depth = 0;
  /** Non-empty when inside raw tag (`script`, `style`, `pre`, `textarea`). */
  let rawTag = "";
  let hasOutput = false;
  /** True when the last emitted token was a block open tag whose body may stay inline. */
  let openInlineCandidate = false;
  let openCandidateTag = "";
  let justOpenedBlock = false;
  let pendingInlineSpace = false;

  /** @param {string} s */
  function writeBlockLine(s) {
    pendingInlineSpace = false;
    if (hasOutput) out.write("\n" + indentOf(depth));
    else out.write(indentOf(depth));
    out.write(s);
    hasOutput = true;
  }

  /** @param {string} tagText */
  function handleTag(tagText) {
    // Comments, doctypes, processing instructions
    if (tagText.startsWith("<!--") || tagText.startsWith("<!") || tagText.startsWith("<?")) {
      openInlineCandidate = false;
      openCandidateTag = "";
      justOpenedBlock = false;
      writeBlockLine(tagText);
      return;
    }

    const isClose = tagText.startsWith("</");
    const nameMatch = /^<\/?\s*([A-Za-z][A-Za-z0-9:-]*)/.exec(tagText);
    const name = nameMatch ? nameMatch[1].toLowerCase() : "";
    const selfClose = tagText.endsWith("/>") || HTML_VOID.has(name);
    const isInline = HTML_INLINE.has(name);

    if (isClose) {
      if (isInline && openInlineCandidate) {
        if (pendingInlineSpace) {
          out.write(" ");
          pendingInlineSpace = false;
        }
        out.write(tagText);
        justOpenedBlock = false;
        return;
      }
      if (depth > 0) depth--;
      if (openInlineCandidate && name === openCandidateTag) {
        // Leaf block element (`<li>One</li>`, `<title>vrtti</title>`) stays on one line.
        pendingInlineSpace = false;
        out.write(tagText);
        openInlineCandidate = false;
        openCandidateTag = "";
        justOpenedBlock = false;
        return;
      }
      openInlineCandidate = false;
      openCandidateTag = "";
      justOpenedBlock = false;
      writeBlockLine(tagText);
      return;
    }

    if (isInline) {
      if (!hasOutput) {
        writeBlockLine(tagText);
      } else if (openInlineCandidate) {
        if (pendingInlineSpace) {
          out.write(" ");
          pendingInlineSpace = false;
        }
        out.write(tagText);
      } else {
        writeBlockLine(tagText);
        openInlineCandidate = true;
        openCandidateTag = "";
      }
      justOpenedBlock = false;
      return;
    }

    // Block / structural open tag
    openInlineCandidate = false;
    openCandidateTag = "";
    justOpenedBlock = false;
    writeBlockLine(tagText);

    if (HTML_RAW.has(name) && !selfClose) {
      rawTag = name;
      return;
    }
    if (!selfClose) {
      depth++;
      openInlineCandidate = true;
      openCandidateTag = name;
      justOpenedBlock = true;
    }
  }

  /** @param {string} text */
  function handleText(text) {
    const collapsed = text.replace(/\s+/g, " ");
    const trimmed = collapsed.trim();
    if (!trimmed) {
      if (openInlineCandidate && !justOpenedBlock && collapsed.length > 0) {
        pendingInlineSpace = true;
      }
      return;
    }
    if (openInlineCandidate) {
      const lead = (!justOpenedBlock && (pendingInlineSpace || /^\s/.test(collapsed))) ? " " : "";
      pendingInlineSpace = /\s$/.test(collapsed);
      justOpenedBlock = false;
      out.write(lead + trimmed);
      hasOutput = true;
    } else {
      writeBlockLine(trimmed);
      openInlineCandidate = true;
      openCandidateTag = "";
      justOpenedBlock = false;
      pendingInlineSpace = /\s$/.test(collapsed);
    }
  }

  /** @param {string} chunk @param {boolean} eof */
  function process(chunk, eof) {
    let data = carry + chunk;
    carry = "";
    let pos = 0;

    while (pos < data.length) {
      if (rawTag) {
        const lower = data.toLowerCase();
        const closeNeedle = "</" + rawTag;
        const idx = lower.indexOf(closeNeedle, pos);
        if (idx < 0) {
          if (eof) {
            out.write(data.slice(pos));
            rawTag = "";
            return;
          }
          // Keep enough tail to match `</script>` split across chunk boundary.
          const keep = Math.max(pos, data.length - (closeNeedle.length + 16));
          if (keep > pos) out.write(data.slice(pos, keep));
          carry = data.slice(keep);
          return;
        }
        const closeEnd = data.indexOf(">", idx + closeNeedle.length);
        if (closeEnd < 0) {
          if (eof) {
            out.write(data.slice(pos));
            rawTag = "";
            return;
          }
          out.write(data.slice(pos, idx));
          carry = data.slice(idx);
          return;
        }
        out.write(data.slice(pos, closeEnd + 1));
        rawTag = "";
        pos = closeEnd + 1;
        continue;
      }

      const lt = data.indexOf("<", pos);
      if (lt < 0) {
        if (eof) {
          handleText(data.slice(pos));
          return;
        }
        // Flush long text nodes in bounded slices.
        if (data.length - pos > 4096) {
          handleText(data.slice(pos, data.length - 16));
          carry = data.slice(data.length - 16);
        } else {
          carry = data.slice(pos);
        }
        return;
      }

      if (lt > pos) {
        handleText(data.slice(pos, lt));
        pos = lt;
      }

      // Comment `<!-- ... -->`
      if (data.startsWith("<!--", pos)) {
        const end = data.indexOf("-->", pos + 4);
        if (end < 0) {
          if (eof) {
            handleTag(data.slice(pos));
            return;
          }
          carry = data.slice(pos);
          return;
        }
        handleTag(data.slice(pos, end + 3));
        pos = end + 3;
        continue;
      }

      if (!eof && data.length - pos < 4 && "<!--".startsWith(data.slice(pos))) {
        carry = data.slice(pos);
        return;
      }

      // Regular tag `<...>` respecting quoted attributes.
      let q = 0;
      let end = -1;
      for (let j = pos + 1; j < data.length; j++) {
        const c = data.charCodeAt(j);
        if (q) {
          if (c === q) q = 0;
        } else if (c === 34 || c === 39) {
          q = c;
        } else if (c === 62) { // >
          end = j;
          break;
        }
      }
      if (end < 0) {
        if (eof) {
          handleText(data.slice(pos));
          return;
        }
        // Guard malformed unclosed `<` over huge chunks.
        if (data.length - pos > 16384) {
          handleText(data.slice(pos, pos + 1));
          pos++;
          continue;
        }
        carry = data.slice(pos);
        return;
      }
      handleTag(data.slice(pos, end + 1));
      pos = end + 1;
    }
  }

  return {
    push(chunk) {
      process(chunk, false);
    },
    finish() {
      process("", true);
      out.flush();
    },
  };
}

// ---------------------------------------------------------------------------
// C-like streaming formatter (JS / TS / JSX / TSX / C#)
// ---------------------------------------------------------------------------

const REGEX_PREV_KEYWORDS = new Set(
  "return case throw in of typeof void delete new yield await else do".split(" ")
);
const ATTACH_AFTER_BRACE = new Set("else catch finally".split(" "));
const CONTROL_SPACE_KW = new Set("if for foreach while switch catch using lock".split(" "));

/** @param {number} c */
function isIdentStart(c) {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36 ||
    c >= 128
  );
}

/** @param {number} c */
function isIdentPart(c) {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

/**
 * Single-pass streaming formatter for C-like brace languages (JS, TS, JSX,
 * TSX, and C#). Preserves strings, template literals, regex literals, verbatim
 * strings, comments, and generics verbatim while breaking minified blocks and
 * statements onto lines with `\t` indentation.
 * @param {string} lang
 * @param {(chunk: string) => void} emit
 */
function createCLikeFormatter(lang, emit) {
  const out = makeWriter(emit);
  const isCSharp = lang === "csharp";
  const isJs = !isCSharp;

  // Cross-chunk scanner modes
  const M_NORMAL = 0;
  const M_DQ = 1;
  const M_SQ = 2;
  const M_TPL = 3;
  const M_REGEX = 4;
  const M_REGEX_CLASS = 5;
  const M_LINE_COMMENT = 6;
  const M_BLOCK_COMMENT = 7;
  const M_CS_VERBATIM = 8;

  let mode = M_NORMAL;
  let escaped = false;
  let prevStar = false;
  let verbatimQuote = false;
  let pendingSlash = false;
  let pendingAt = false;

  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  let hasOutput = false;
  let atLineStart = true;
  let pendingOpenBrace = false;
  let afterCloseBrace = false;
  let needNewline = false;
  let pendingBlankLine = false;
  let sawNewline = false;
  let sawSpace = false;
  let lastWord = "";
  let lastChar = "";
  let canStartRegex = true;

  function currentIndent() {
    return braceDepth + parenDepth + bracketDepth;
  }

  /** @param {number} [dedent] */
  function writeLineStart(dedent = 0) {
    if (pendingOpenBrace) {
      braceDepth++;
      pendingOpenBrace = false;
      out.write("\n" + indentOf(currentIndent() - dedent));
    } else if (hasOutput) {
      out.write((pendingBlankLine ? "\n\n" : "\n") + indentOf(currentIndent() - dedent));
    } else {
      out.write(indentOf(currentIndent() - dedent));
    }
    atLineStart = false;
    needNewline = false;
    afterCloseBrace = false;
    pendingBlankLine = false;
    sawNewline = false;
    sawSpace = false;
  }

  /** Ensure we are positioned properly before emitting a regular token. @param {string} nextWord @param {string} nextChar */
  function beforeNormalToken(nextWord, nextChar) {
    if (pendingOpenBrace) {
      writeLineStart(0);
      return;
    }
    if (afterCloseBrace) {
      const attachWord =
        (nextWord && ATTACH_AFTER_BRACE.has(nextWord)) ||
        (nextWord === "while" && !sawNewline);
      const attach =
        attachWord ||
        nextChar === ";" ||
        nextChar === "," ||
        nextChar === ")" ||
        nextChar === "]" ||
        nextChar === "." ||
        nextChar === "?" ||
        nextChar === ":";
      if (attach) {
        afterCloseBrace = false;
        needNewline = false;
        if (attachWord) out.write(" ");
        sawSpace = false;
        sawNewline = false;
        return;
      }
      writeLineStart(0);
      return;
    }
    if (needNewline || atLineStart || sawNewline) {
      writeLineStart(0);
      return;
    }
    if (sawSpace) {
      // Preserve single space between tokens on the same line (never after open delimiters).
      if (
        lastChar &&
        lastChar !== "(" &&
        lastChar !== "[" &&
        lastChar !== "{" &&
        lastChar !== "." &&
        lastChar !== "\n" &&
        nextChar !== ";" &&
        nextChar !== "," &&
        nextChar !== ")" &&
        nextChar !== "]"
      ) {
        out.write(" ");
      }
      sawSpace = false;
    }
  }

  /** @param {string} chunk */
  function push(chunk) {
    const len = chunk.length;
    let i = 0;

    while (i < len) {
      // Quoted strings / templates / regexes / verbatim strings: copy verbatim.
      if (mode === M_DQ || mode === M_SQ || mode === M_TPL) {
        const quote = mode === M_DQ ? 34 : mode === M_SQ ? 39 : 96;
        const start = i;
        while (i < len) {
          const c = chunk.charCodeAt(i);
          if (escaped) {
            escaped = false;
            i++;
            continue;
          }
          if (c === 92) {
            escaped = true;
            i++;
            continue;
          }
          if (c === quote) {
            out.write(chunk.slice(start, i + 1));
            mode = M_NORMAL;
            lastWord = "";
            lastChar = chunk[i];
            canStartRegex = false;
            hasOutput = true;
            i++;
            break;
          }
          i++;
        }
        if (mode !== M_NORMAL && start < len) {
          out.write(chunk.slice(start, len));
          hasOutput = true;
        }
        continue;
      }

      if (mode === M_CS_VERBATIM) {
        const start = i;
        if (verbatimQuote) {
          verbatimQuote = false;
          if (chunk.charCodeAt(i) === 34) {
            out.write('"');
            i++;
            continue;
          }
          mode = M_NORMAL;
          lastChar = '"';
          lastWord = "";
          canStartRegex = false;
          continue;
        }
        while (i < len) {
          const q = chunk.indexOf('"', i);
          if (q < 0) {
            out.write(chunk.slice(start, len));
            return;
          }
          if (q + 1 >= len) {
            out.write(chunk.slice(start, len));
            verbatimQuote = true;
            return;
          }
          if (chunk.charCodeAt(q + 1) === 34) {
            i = q + 2;
            continue;
          }
          out.write(chunk.slice(start, q + 1));
          mode = M_NORMAL;
          lastChar = '"';
          lastWord = "";
          canStartRegex = false;
          i = q + 1;
          break;
        }
        continue;
      }

      if (mode === M_REGEX || mode === M_REGEX_CLASS) {
        const start = i;
        while (i < len) {
          const c = chunk.charCodeAt(i);
          if (escaped) {
            escaped = false;
            i++;
            continue;
          }
          if (c === 92) {
            escaped = true;
            i++;
            continue;
          }
          if (mode === M_REGEX_CLASS) {
            if (c === 93) mode = M_REGEX;
            i++;
            continue;
          }
          if (c === 91) {
            mode = M_REGEX_CLASS;
            i++;
            continue;
          }
          if (c === 47 || c === 10) {
            out.write(chunk.slice(start, i + 1));
            mode = M_NORMAL;
            lastChar = chunk[i];
            lastWord = "";
            canStartRegex = false;
            i++;
            break;
          }
          i++;
        }
        if ((mode === M_REGEX || mode === M_REGEX_CLASS) && start < len) {
          out.write(chunk.slice(start, len));
        }
        continue;
      }

      if (mode === M_LINE_COMMENT) {
        const nl = chunk.indexOf("\n", i);
        if (nl < 0) {
          out.write(chunk.slice(i));
          return;
        }
        out.write(chunk.slice(i, nl).trimEnd());
        mode = M_NORMAL;
        needNewline = true;
        sawNewline = true;
        sawSpace = false;
        lastChar = "\n";
        lastWord = "";
        i = nl + 1;
        continue;
      }

      if (mode === M_BLOCK_COMMENT) {
        const start = i;
        if (prevStar) {
          prevStar = false;
          if (chunk.charCodeAt(i) === 47) {
            out.write("/");
            mode = M_NORMAL;
            lastChar = "/";
            lastWord = "";
            i++;
            continue;
          }
          if (chunk.charCodeAt(i) === 42) prevStar = true;
          out.write(chunk[i]);
          i++;
          continue;
        }
        while (i < len) {
          const star = chunk.indexOf("*", i);
          if (star < 0) {
            out.write(chunk.slice(start, len));
            return;
          }
          if (star + 1 >= len) {
            out.write(chunk.slice(start, len));
            prevStar = true;
            return;
          }
          if (chunk.charCodeAt(star + 1) === 47) {
            out.write(chunk.slice(start, star + 2));
            mode = M_NORMAL;
            lastChar = "/";
            lastWord = "";
            i = star + 2;
            break;
          }
          i = star + 1;
        }
        continue;
      }

      // Deferred `@` in C#
      if (pendingAt) {
        pendingAt = false;
        if (chunk.charCodeAt(i) === 34) {
          beforeNormalToken("", "@");
          out.write('@"');
          mode = M_CS_VERBATIM;
          hasOutput = true;
          i++;
          continue;
        }
        beforeNormalToken("", "@");
        out.write("@");
        hasOutput = true;
        lastChar = "@";
        lastWord = "";
      }

      // Deferred `/` (could be //, /*, regex, or division)
      if (pendingSlash) {
        pendingSlash = false;
        const c = chunk.charCodeAt(i);
        if (c === 47) { // //
          if (!atLineStart && !sawNewline && hasOutput) {
            // A comment on the same line after `{` still opens a real block,
            // never an empty `{}` pair.
            if (pendingOpenBrace) {
              braceDepth++;
              pendingOpenBrace = false;
            }
            out.write(" //");
          } else {
            beforeNormalToken("", "/");
            out.write("//");
          }
          mode = M_LINE_COMMENT;
          hasOutput = true;
          i++;
          continue;
        }
        if (c === 42) { // /*
          if (!atLineStart && !sawNewline && !pendingOpenBrace && !needNewline && !afterCloseBrace && hasOutput) {
            out.write(" /*");
          } else {
            beforeNormalToken("", "/");
            out.write("/*");
          }
          mode = M_BLOCK_COMMENT;
          prevStar = false;
          hasOutput = true;
          i++;
          continue;
        }
        if (isJs && canStartRegex) {
          beforeNormalToken("", "/");
          out.write("/");
          mode = M_REGEX;
          escaped = false;
          hasOutput = true;
          continue;
        }
        beforeNormalToken("", "/");
        out.write("/");
        hasOutput = true;
        lastChar = "/";
        lastWord = "";
        canStartRegex = true;
        continue;
      }

      // M_NORMAL
      const c = chunk.charCodeAt(i);
      if (c === 35 && (!hasOutput || atLineStart || sawNewline)) {
        // Shebang (`#!/...`) or C# preprocessor directive (`#if`, `#region`):
        // keep the entire directive line verbatim.
        if (hasOutput) writeLineStart(0);
        else atLineStart = false;
        out.write("#");
        mode = M_LINE_COMMENT;
        hasOutput = true;
        i++;
        continue;
      }
      if (c === 32 || c === 9 || c === 13) {
        sawSpace = true;
        i++;
        continue;
      }
      if (c === 10) {
        if (sawNewline && !pendingOpenBrace && !atLineStart) {
          pendingBlankLine = true;
        }
        sawNewline = true;
        sawSpace = false;
        i++;
        continue;
      }
      if (c === 47) { // /
        pendingSlash = true;
        i++;
        continue;
      }
      if (isCSharp && c === 64) { // @
        pendingAt = true;
        i++;
        continue;
      }
      if (c === 34 || c === 39 || (isJs && c === 96)) {
        beforeNormalToken("", chunk[i]);
        out.write(chunk[i]);
        mode = c === 34 ? M_DQ : c === 39 ? M_SQ : M_TPL;
        escaped = false;
        hasOutput = true;
        i++;
        continue;
      }

      if (c === 123) { // {
        if (pendingOpenBrace) {
          writeLineStart(0);
        } else if (afterCloseBrace || needNewline || atLineStart) {
          writeLineStart(0);
        } else if (
          hasOutput &&
          lastChar !== "(" &&
          lastChar !== "[" &&
          lastChar !== "{" &&
          lastChar !== "\n" &&
          lastChar !== " "
        ) {
          out.write(" ");
        }
        out.write("{");
        hasOutput = true;
        pendingOpenBrace = true;
        sawSpace = false;
        sawNewline = false;
        lastChar = "{";
        lastWord = "";
        canStartRegex = true;
        i++;
        continue;
      }

      if (c === 125) { // }
        if (pendingOpenBrace) {
          // Empty `{}` stays compact on one line.
          out.write("}");
          pendingOpenBrace = false;
        } else {
          if (braceDepth > 0) braceDepth--;
          out.write("\n" + indentOf(currentIndent()) + "}");
        }
        hasOutput = true;
        atLineStart = false;
        needNewline = false;
        afterCloseBrace = true;
        pendingBlankLine = false;
        sawSpace = false;
        sawNewline = false;
        lastChar = "}";
        lastWord = "";
        canStartRegex = true;
        i++;
        continue;
      }

      if (c === 59) { // ;
        if (pendingOpenBrace) {
          writeLineStart(0);
        } else if (afterCloseBrace) {
          afterCloseBrace = false;
        } else if (atLineStart) {
          writeLineStart(0);
        }
        out.write(";");
        hasOutput = true;
        lastChar = ";";
        lastWord = "";
        canStartRegex = true;
        sawSpace = false;
        sawNewline = false;
        if (parenDepth === 0) {
          needNewline = true;
        } else {
          // Inside `for (a; b; c)`: keep on one line with space after `;`.
          sawSpace = true;
        }
        i++;
        continue;
      }

      if (c === 44) { // ,
        if (pendingOpenBrace) {
          writeLineStart(0);
        } else if (afterCloseBrace) {
          afterCloseBrace = false;
        } else if (atLineStart) {
          writeLineStart(0);
        }
        out.write(",");
        hasOutput = true;
        lastChar = ",";
        lastWord = "";
        canStartRegex = true;
        sawNewline = false;
        sawSpace = true;
        i++;
        continue;
      }

      if (c === 40) { // (
        if (lastWord && CONTROL_SPACE_KW.has(lastWord) && !atLineStart && !sawNewline) {
          sawSpace = true;
        }
        beforeNormalToken("", "(");
        out.write("(");
        parenDepth++;
        hasOutput = true;
        lastChar = "(";
        lastWord = "";
        canStartRegex = true;
        i++;
        continue;
      }

      if (c === 41) { // )
        if (parenDepth > 0) parenDepth--;
        if (sawNewline || atLineStart || needNewline || pendingOpenBrace) {
          writeLineStart(0);
        } else {
          afterCloseBrace = false;
          sawSpace = false;
        }
        out.write(")");
        hasOutput = true;
        lastChar = ")";
        lastWord = "";
        canStartRegex = false;
        i++;
        continue;
      }

      if (c === 91) { // [
        beforeNormalToken("", "[");
        out.write("[");
        bracketDepth++;
        hasOutput = true;
        lastChar = "[";
        lastWord = "";
        canStartRegex = true;
        i++;
        continue;
      }

      if (c === 93) { // ]
        if (bracketDepth > 0) bracketDepth--;
        if (sawNewline || atLineStart || needNewline || pendingOpenBrace) {
          writeLineStart(0);
        } else {
          afterCloseBrace = false;
          sawSpace = false;
        }
        out.write("]");
        hasOutput = true;
        lastChar = "]";
        lastWord = "";
        canStartRegex = false;
        i++;
        continue;
      }

      // Identifier or keyword
      if (isIdentStart(c)) {
        const start = i;
        i++;
        while (i < len && isIdentPart(chunk.charCodeAt(i))) i++;
        const word = chunk.slice(start, i);
        beforeNormalToken(word, word[0]);
        out.write(word);
        hasOutput = true;
        lastWord = word;
        lastChar = word[word.length - 1];
        canStartRegex = REGEX_PREV_KEYWORDS.has(word);
        continue;
      }

      // Number or punctuation/operator
      const start = i;
      if (c >= 48 && c <= 57) {
        i++;
        while (i < len) {
          const d = chunk.charCodeAt(i);
          if ((d >= 48 && d <= 57) || (d >= 65 && d <= 90) || (d >= 97 && d <= 122) || d === 95 || d === 46) {
            i++;
          } else {
            break;
          }
        }
        const num = chunk.slice(start, i);
        beforeNormalToken("", num[0]);
        out.write(num);
        hasOutput = true;
        lastWord = "";
        lastChar = num[num.length - 1];
        canStartRegex = false;
        continue;
      }

      const ch = chunk[i];
      beforeNormalToken("", ch);
      out.write(ch);
      hasOutput = true;
      lastWord = "";
      lastChar = ch;
      canStartRegex = "=!?:&|^~+-*%<>".includes(ch);
      i++;
    }
  }

  function finish() {
    if (pendingAt) {
      beforeNormalToken("", "@");
      out.write("@");
      pendingAt = false;
    }
    if (pendingSlash) {
      beforeNormalToken("", "/");
      out.write("/");
      pendingSlash = false;
    }
    out.flush();
  }

  return { push, finish };
}
