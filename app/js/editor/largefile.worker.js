// @ts-check
// Off-main-thread large-file piece-table engine for browsers, phones, and
// older desktop shells without the native Rust `bigfile_*` commands.
//
// Stores original text as ~64 KiB JS string chunks (UTF-16 native, matching
// CodeMirror positions 1-to-1) rather than one monolithic string, streams
// browser `File` objects in 1 MiB slices with live progress and cancellation,
// and keeps edits, undo/redo, window slicing, and full-file search off the
// main thread.

const READ_CHUNK_BYTES = 1024 * 1024;
const PIECE_CHARS = 64 * 1024;
const LINE_SNAP_LIMIT = 4096;
const LONG_LINE_MARK = 8192;
const PROGRESS_INTERVAL_MS = 30;
const MAX_SEARCH_COUNT = 10000;
const MAX_WINDOW_HIGHLIGHTS = 2000;
const UNDO_COALESCE_MS = 600;
const MAX_UNDO_ENTRIES = 300;
const MAX_READ_RANGE = 1024 * 1024;

/**
 * @typedef {{ source: 0 | 1, idx: number, start: number, len: number, newlines: number }} Piece
 * @typedef {{ pos: number, removeLen: number, insert: string }} EditOp
 * @typedef {{
 *   undoOps: EditOp[],
 *   redoOps: EditOp[],
 *   beforeCursor: number,
 *   afterCursor: number,
 *   timestamp: number,
 *   coalesceable: boolean,
 * }} UndoEntry
 */

/** @param {string} s */
function countNewlines(s) {
  let nl = 0;
  let idx = s.indexOf("\n");
  while (idx >= 0) {
    nl++;
    idx = s.indexOf("\n", idx + 1);
  }
  return nl;
}

/** @param {string} s */
function normalizeEols(s) {
  if (!s.includes("\r")) return s;
  return s.replace(/\r\n?/g, "\n");
}

/**
 * Avoid splitting a UTF-16 surrogate pair when slicing at `pos`.
 * @param {string} s
 * @param {number} pos
 */
function safeBoundary(s, pos) {
  if (pos <= 0 || pos >= s.length) return Math.max(0, Math.min(pos, s.length));
  const code = s.charCodeAt(pos - 1);
  if (code >= 0xd800 && code <= 0xdbff) return pos + 1;
  return pos;
}

/**
 * Normalize `\r\n` and `\r` in a streamed chunk while carrying a trailing `\r`
 * across chunk boundaries.
 * @param {string} chunk
 * @param {{ pendingCr: boolean, crlfCount: number, lfCount: number }} state
 */
function normalizeStreamChunk(chunk, state) {
  let text = chunk;
  let prefix = "";
  if (state.pendingCr) {
    state.pendingCr = false;
    if (text.startsWith("\n")) {
      state.crlfCount++;
      prefix = "\n";
      text = text.slice(1);
    } else {
      prefix = "\n";
    }
  }
  if (!text) return prefix;
  if (!text.includes("\r")) {
    state.lfCount += countNewlines(text);
    return prefix + text;
  }
  if (text.endsWith("\r")) {
    state.pendingCr = true;
    text = text.slice(0, -1);
  }
  let out = prefix;
  let segStart = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13) {
      if (i > segStart) out += text.slice(segStart, i);
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        state.crlfCount++;
        out += "\n";
        i++;
      } else {
        out += "\n";
      }
      segStart = i + 1;
    } else if (c === 10) {
      state.lfCount++;
    }
  }
  if (segStart < text.length) out += text.slice(segStart);
  return out;
}

class WorkerPieceDoc {
  /**
   * @param {string[]} originalChunks
   * @param {boolean} crlf
   * @param {number} byteSize
   */
  constructor(originalChunks, crlf, byteSize) {
    /** @type {string[]} */
    this.originalChunks = originalChunks;
    /** @type {string[]} */
    this.addChunks = [];
    /** @type {Piece[]} */
    this.pieces = [];
    this.crlf = crlf;
    this.totalBytes = byteSize;
    this.totalUtf16 = 0;
    this.totalLines = 1;
    this.maxLineUtf16 = 0;
    this.dirty = false;
    /** @type {UndoEntry[]} */
    this.undoStack = [];
    /** @type {UndoEntry[]} */
    this.redoStack = [];
    /** @type {number | null} */
    this.cleanUndoDepth = 0;
    this.searchGen = 0;

    let curLine = 0;
    let totalNl = 0;
    for (let i = 0; i < originalChunks.length; i++) {
      const ch = originalChunks[i];
      if (!ch.length) continue;
      const nl = countNewlines(ch);
      if (nl === 0) {
        curLine += ch.length;
        if (curLine > this.maxLineUtf16) this.maxLineUtf16 = curLine;
      } else {
        let pos = 0;
        let nextNl = ch.indexOf("\n", pos);
        while (nextNl >= 0) {
          curLine += nextNl - pos;
          if (curLine > this.maxLineUtf16) this.maxLineUtf16 = curLine;
          curLine = 0;
          pos = nextNl + 1;
          nextNl = ch.indexOf("\n", pos);
        }
        curLine = ch.length - pos;
        if (curLine > this.maxLineUtf16) this.maxLineUtf16 = curLine;
      }
      this.pieces.push({ source: 0, idx: i, start: 0, len: ch.length, newlines: nl });
      this.totalUtf16 += ch.length;
      totalNl += nl;
    }
    this.totalLines = totalNl + 1;
  }

  /** @param {Piece} p */
  pieceStr(p) {
    const src = p.source === 0 ? this.originalChunks[p.idx] : this.addChunks[p.idx];
    return p.start === 0 && p.len === src.length ? src : src.slice(p.start, p.start + p.len);
  }

  /** @param {number} from @param {number} to */
  slice(from, to) {
    const a = Math.max(0, Math.min(from, this.totalUtf16));
    const b = Math.max(a, Math.min(to, this.totalUtf16));
    if (b <= a) return "";
    let out = "";
    let acc = 0;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      const pEnd = acc + p.len;
      if (pEnd <= a) {
        acc = pEnd;
        continue;
      }
      if (acc >= b) break;
      const src = p.source === 0 ? this.originalChunks[p.idx] : this.addChunks[p.idx];
      const relStart = Math.max(0, a - acc);
      const relEnd = Math.min(p.len, b - acc);
      out += src.slice(p.start + relStart, p.start + relEnd);
      acc = pEnd;
    }
    return out;
  }

  firstLinePreview() {
    const head = this.slice(0, Math.min(256, this.totalUtf16));
    for (const line of head.split("\n")) {
      const trimmed = line.trim();
      if (trimmed) return trimmed.slice(0, 120);
    }
    return "";
  }

  /** @param {number} offset */
  alignOffset(offset) {
    const target = Math.max(0, Math.min(offset, this.totalUtf16));
    if (target === 0 || target >= this.totalUtf16) return target;
    const ch = this.slice(target - 1, target);
    const code = ch.charCodeAt(0);
    // Do not split a UTF-16 surrogate pair.
    if (code >= 0xd800 && code <= 0xdbff) return Math.min(target + 1, this.totalUtf16);
    return target;
  }

  /** @param {number} offset @returns {{ line: number, col: number }} */
  lineColAt(offset) {
    const target = Math.max(0, Math.min(offset, this.totalUtf16));
    if (this.pieces.length === 0 || target === 0) return { line: 1, col: 1 };
    let acc = 0;
    let accNl = 0;
    let hitIdx = this.pieces.length - 1;
    let hitRel = this.pieces[hitIdx].len;

    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      if (acc + p.len >= target) {
        hitIdx = i;
        hitRel = target - acc;
        break;
      }
      acc += p.len;
      accNl += p.newlines;
    }

    const p = this.pieces[hitIdx];
    const src = p.source === 0 ? this.originalChunks[p.idx] : this.addChunks[p.idx];
    const prefix = src.slice(p.start, p.start + hitRel);
    const lastNl = prefix.lastIndexOf("\n");
    const nlInPrefix = lastNl >= 0 ? countNewlines(prefix) : 0;
    const line = accNl + nlInPrefix + 1;
    if (lastNl >= 0) {
      return { line, col: prefix.length - lastNl };
    }

    let col = prefix.length;
    for (let i = hitIdx - 1; i >= 0; i--) {
      const prev = this.pieces[i];
      if (prev.newlines === 0) {
        col += prev.len;
        continue;
      }
      const ps = this.pieceStr(prev);
      const nl = ps.lastIndexOf("\n");
      if (nl >= 0) col += ps.length - nl - 1;
      break;
    }
    return { line, col: col + 1 };
  }

  /** @param {number} lineNo */
  offsetAtLine(lineNo) {
    if (lineNo <= 1 || this.pieces.length === 0) return 0;
    const needNl = Math.min(lineNo - 1, Math.max(0, this.totalLines - 1));
    if (needNl === 0) return 0;
    let acc = 0;
    let accNl = 0;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      if (accNl + p.newlines >= needNl) {
        const ps = this.pieceStr(p);
        let rem = needNl - accNl;
        let idx = -1;
        while (rem > 0) {
          idx = ps.indexOf("\n", idx + 1);
          if (idx < 0) break;
          rem--;
        }
        if (idx >= 0) return acc + idx + 1;
      }
      acc += p.len;
      accNl += p.newlines;
    }
    return this.totalUtf16;
  }

  /**
   * @param {number} centerUtf16
   * @param {number} maxChars
   * @param {boolean} snapLine
   * @param {number | null} targetLine
   */
  window(centerUtf16, maxChars, snapLine, targetLine) {
    const cap = Math.max(4096, Math.min(maxChars || 65536, 256 * 1024));
    const center =
      typeof targetLine === "number"
        ? this.offsetAtLine(targetLine)
        : Math.max(0, Math.min(centerUtf16, this.totalUtf16));
    const half = Math.floor(cap / 2);
    let winStart =
      typeof targetLine === "number"
        ? Math.max(0, center - Math.floor(cap / 4))
        : center <= half
          ? 0
          : center + half >= this.totalUtf16
            ? Math.max(0, this.totalUtf16 - cap)
            : center - half;
    let winEnd = Math.min(this.totalUtf16, winStart + cap);

    if (snapLine && this.totalUtf16 > 0) {
      if (winStart > 0) {
        const lookFrom = Math.max(0, winStart - LINE_SNAP_LIMIT);
        const back = this.slice(lookFrom, winStart);
        const nl = back.lastIndexOf("\n");
        if (nl >= 0) winStart = lookFrom + nl + 1;
      }
      if (winEnd < this.totalUtf16) {
        const lookTo = Math.min(this.totalUtf16, winEnd + LINE_SNAP_LIMIT);
        const fwd = this.slice(winEnd, lookTo);
        const nl = fwd.indexOf("\n");
        if (nl >= 0) winEnd += nl;
      }
    }

    winStart = this.alignOffset(winStart);
    winEnd = Math.max(winStart, this.alignOffset(winEnd));
    const text = this.slice(winStart, winEnd);
    const lc = this.lineColAt(winStart);

    let maxInWin = 0;
    let pos = 0;
    while (pos <= text.length) {
      const nl = text.indexOf("\n", pos);
      const len = (nl < 0 ? text.length : nl) - pos;
      if (len > maxInWin) maxInWin = len;
      if (nl < 0) break;
      pos = nl + 1;
    }
    const isLongLine =
      lc.col > 1 || maxInWin > LONG_LINE_MARK || this.maxLineUtf16 > LONG_LINE_MARK;

    return {
      text,
      windowStart: winStart,
      windowEnd: winStart + text.length,
      startLine: lc.line,
      startCol: lc.col,
      totalUtf16: this.totalUtf16,
      totalLines: this.totalLines,
      totalBytes: this.totalBytes,
      maxLineUtf16: this.maxLineUtf16,
      dirty: this.dirty,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      isLongLine,
    };
  }

  /** @param {number} from @param {number} to @param {string} insert */
  replaceRaw(from, to, insert) {
    const a = Math.max(0, Math.min(from, this.totalUtf16));
    const b = Math.max(a, Math.min(to, this.totalUtf16));
    if (a === b && !insert.length) return;

    /** @type {Piece | null} */
    let newPiece = null;
    if (insert.length > 0) {
      const idx = this.addChunks.length;
      this.addChunks.push(insert);
      newPiece = {
        source: 1,
        idx,
        start: 0,
        len: insert.length,
        newlines: countNewlines(insert),
      };
    }

    /** @type {Piece[]} */
    const next = [];
    /** @param {Piece} p */
    const pushCoalesced = (p) => {
      if (p.len === 0) return;
      const last = next[next.length - 1];
      if (
        last &&
        last.source === p.source &&
        last.idx === p.idx &&
        last.start + last.len === p.start &&
        last.len + p.len <= PIECE_CHARS
      ) {
        last.len += p.len;
        last.newlines += p.newlines;
        return;
      }
      next.push(p);
    };

    let acc = 0;
    let inserted = false;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      const pStart = acc;
      const pEnd = acc + p.len;
      acc = pEnd;

      if (pEnd <= a) {
        pushCoalesced(p);
        continue;
      }
      if (pStart >= b) {
        if (!inserted) {
          if (newPiece) pushCoalesced(newPiece);
          inserted = true;
        }
        pushCoalesced(p);
        continue;
      }

      const src = p.source === 0 ? this.originalChunks[p.idx] : this.addChunks[p.idx];
      if (a > pStart) {
        const leftLen = a - pStart;
        const leftText = src.slice(p.start, p.start + leftLen);
        pushCoalesced({
          source: p.source,
          idx: p.idx,
          start: p.start,
          len: leftLen,
          newlines: countNewlines(leftText),
        });
      }
      if (!inserted) {
        if (newPiece) pushCoalesced(newPiece);
        inserted = true;
      }
      if (b < pEnd) {
        const cut = b - pStart;
        const rightLen = p.len - cut;
        const rightText = src.slice(p.start + cut, p.start + p.len);
        pushCoalesced({
          source: p.source,
          idx: p.idx,
          start: p.start + cut,
          len: rightLen,
          newlines: countNewlines(rightText),
        });
      }
    }
    if (!inserted && newPiece) pushCoalesced(newPiece);

    this.pieces = next;
    let totalUtf16 = 0;
    let totalNl = 0;
    for (let i = 0; i < this.pieces.length; i++) {
      totalUtf16 += this.pieces[i].len;
      totalNl += this.pieces[i].newlines;
    }
    // Track approximate byte delta for status display without re-encoding all pieces.
    const removedChars = b - a;
    this.totalBytes = Math.max(0, this.totalBytes + insert.length - removedChars);
    this.totalUtf16 = totalUtf16;
    this.totalLines = totalNl + 1;
  }

  /** @param {Array<{from: number, to: number, insert: string}>} edits */
  applyEdits(edits) {
    if (!edits || !edits.length) return this.editResult();
    const sorted = [...edits].sort((x, y) => x.from - y.from || x.to - y.to);
    /** @type {EditOp[]} */
    const undoOps = [];
    /** @type {EditOp[]} */
    const redoOps = [];
    let delta = 0;
    let beforeCursor = 0;
    let afterCursor = 0;

    for (let i = 0; i < sorted.length; i++) {
      const e = sorted[i];
      const curFrom = Math.max(0, Math.min(this.totalUtf16, e.from + delta));
      const curTo = Math.max(curFrom, Math.min(this.totalUtf16, e.to + delta));
      const removed = this.slice(curFrom, curTo);
      const ins = normalizeEols(e.insert || "");
      if (i === 0) beforeCursor = curFrom + removed.length;
      this.replaceRaw(curFrom, curTo, ins);
      afterCursor = curFrom + ins.length;
      redoOps.push({ pos: curFrom, removeLen: removed.length, insert: ins });
      undoOps.push({ pos: curFrom, removeLen: ins.length, insert: removed });
      delta += ins.length - removed.length;
    }
    undoOps.reverse();

    const now = Date.now();
    const single = redoOps.length === 1;
    const coalesceable =
      single &&
      ((redoOps[0].removeLen === 0 && redoOps[0].insert.length === 1 && redoOps[0].insert !== "\n") ||
        (redoOps[0].insert.length === 0 && redoOps[0].removeLen === 1));

    this.redoStack.length = 0;
    if (this.cleanUndoDepth !== null && this.cleanUndoDepth > this.undoStack.length) {
      this.cleanUndoDepth = null;
    }

    let merged = false;
    if (coalesceable && this.undoStack.length > 0) {
      const top = this.undoStack[this.undoStack.length - 1];
      if (
        top.coalesceable &&
        now - top.timestamp <= UNDO_COALESCE_MS &&
        top.redoOps.length === 1 &&
        top.undoOps.length === 1
      ) {
        const cur = redoOps[0];
        const prev = top.redoOps[0];
        const prevU = top.undoOps[0];
        if (cur.removeLen === 0 && prev.removeLen === 0 && cur.pos === prev.pos + prev.insert.length) {
          prev.insert += cur.insert;
          prevU.removeLen += cur.insert.length;
          top.afterCursor = afterCursor;
          top.timestamp = now;
          merged = true;
        } else if (cur.insert.length === 0 && prev.insert.length === 0 && cur.pos + cur.removeLen === prev.pos) {
          prev.pos = cur.pos;
          prev.removeLen += cur.removeLen;
          prevU.pos = cur.pos;
          prevU.insert = undoOps[0].insert + prevU.insert;
          top.afterCursor = afterCursor;
          top.timestamp = now;
          merged = true;
        }
      }
    }

    if (!merged) {
      this.undoStack.push({
        undoOps,
        redoOps,
        beforeCursor,
        afterCursor,
        timestamp: now,
        coalesceable,
      });
      if (this.undoStack.length > MAX_UNDO_ENTRIES) {
        const dropN = this.undoStack.length - MAX_UNDO_ENTRIES;
        this.undoStack.splice(0, dropN);
        this.cleanUndoDepth =
          this.cleanUndoDepth === null || this.cleanUndoDepth < dropN
            ? null
            : this.cleanUndoDepth - dropN;
      }
    }

    this.dirty = this.cleanUndoDepth !== this.undoStack.length;
    return this.editResult();
  }

  /** @param {number} maxChars */
  undo(maxChars) {
    const entry = this.undoStack.pop();
    if (!entry) return this.emptyUndoRedo();
    for (const op of entry.undoOps) {
      this.replaceRaw(op.pos, op.pos + op.removeLen, op.insert);
    }
    const cursor = Math.min(entry.beforeCursor, this.totalUtf16);
    this.redoStack.push(entry);
    this.dirty = this.cleanUndoDepth !== this.undoStack.length;
    return {
      ok: true,
      cursorUtf16: cursor,
      window: this.window(cursor, maxChars, true, null),
      ...this.editResult(),
    };
  }

  /** @param {number} maxChars */
  redo(maxChars) {
    const entry = this.redoStack.pop();
    if (!entry) return this.emptyUndoRedo();
    for (const op of entry.redoOps) {
      this.replaceRaw(op.pos, op.pos + op.removeLen, op.insert);
    }
    const cursor = Math.min(entry.afterCursor, this.totalUtf16);
    this.undoStack.push(entry);
    this.dirty = this.cleanUndoDepth !== this.undoStack.length;
    return {
      ok: true,
      cursorUtf16: cursor,
      window: this.window(cursor, maxChars, true, null),
      ...this.editResult(),
    };
  }

  editResult() {
    return {
      totalUtf16: this.totalUtf16,
      totalLines: this.totalLines,
      totalBytes: this.totalBytes,
      dirty: this.dirty,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
    };
  }

  emptyUndoRedo() {
    return { ok: false, cursorUtf16: 0, window: null, ...this.editResult() };
  }

  /**
   * @param {string} query
   * @param {boolean} matchCase
   * @param {number} fromUtf16
   * @param {number} direction
   * @param {number} windowStart
   * @param {number} windowEnd
   * @param {number} expectedGen
   */
  search(query, matchCase, fromUtf16, direction, windowStart, windowEnd, expectedGen) {
    if (!query) {
      return {
        query: "",
        totalMatches: 0,
        capped: false,
        activeIndex: null,
        activeMatch: null,
        windowMatches: [],
        cancelled: false,
      };
    }
    const needle = matchCase ? query : query.toLowerCase();
    const nlen = needle.length;
    const overlap = Math.max(0, nlen - 1);

    let totalMatches = 0;
    let capped = false;
    /** @type {Array<{from: number, to: number}>} */
    const windowMatches = [];
    /** @type {{ idx: number, range: { from: number, to: number } } | null} */
    let firstMatch = null;
    /** @type {{ idx: number, range: { from: number, to: number } } | null} */
    let lastMatch = null;
    /** @type {{ idx: number, range: { from: number, to: number } } | null} */
    let nextMatch = null;
    /** @type {{ idx: number, range: { from: number, to: number } } | null} */
    let prevMatch = null;

    let tail = "";
    let docPos = 0;
    let lastHitEnd = 0;

    for (let pi = 0; pi < this.pieces.length; pi++) {
      if (expectedGen && this.searchGen !== expectedGen) {
        return {
          query,
          totalMatches: 0,
          capped: false,
          activeIndex: null,
          activeMatch: null,
          windowMatches: [],
          cancelled: true,
        };
      }
      const ps = this.pieceStr(this.pieces[pi]);
      const hay = tail ? tail + ps : ps;
      const hayStart = docPos - tail.length;
      const scan = matchCase ? hay : hay.toLowerCase();

      let idx = scan.indexOf(needle, 0);
      while (idx >= 0) {
        const hitFrom = hayStart + idx;
        const hitTo = hitFrom + nlen;
        if (hitFrom >= lastHitEnd) {
          lastHitEnd = hitTo;
          if (hitTo > windowStart && hitFrom < windowEnd && windowMatches.length < MAX_WINDOW_HIGHLIGHTS) {
            windowMatches.push({ from: hitFrom, to: hitTo });
          }
          if (totalMatches < MAX_SEARCH_COUNT) {
            const m = { idx: totalMatches, range: { from: hitFrom, to: hitTo } };
            if (!firstMatch) firstMatch = m;
            lastMatch = m;
            if (direction >= 0 && !nextMatch && hitFrom >= fromUtf16) nextMatch = m;
            if (direction < 0 && hitFrom < fromUtf16) prevMatch = m;
            totalMatches++;
          } else {
            capped = true;
            if (direction >= 0 && !nextMatch && hitFrom >= fromUtf16) {
              nextMatch = { idx: totalMatches, range: { from: hitFrom, to: hitTo } };
            }
            if (direction < 0 && hitFrom < fromUtf16) {
              prevMatch = { idx: totalMatches, range: { from: hitFrom, to: hitTo } };
            }
          }
          idx = scan.indexOf(needle, idx + nlen);
        } else {
          idx = scan.indexOf(needle, idx + 1);
        }
      }

      tail = overlap > 0 ? hay.slice(Math.max(0, hay.length - overlap)) : "";
      docPos += ps.length;
    }

    const picked = direction < 0 ? prevMatch || lastMatch : nextMatch || firstMatch;
    return {
      query,
      totalMatches,
      capped,
      activeIndex: picked ? picked.idx : null,
      activeMatch: picked ? picked.range : null,
      windowMatches,
      cancelled: false,
    };
  }

  /**
   * @param {string} query
   * @param {string} replacement
   * @param {boolean} matchCase
   * @param {number} centerUtf16
   * @param {number} maxChars
   */
  replaceAll(query, replacement, matchCase, centerUtf16, maxChars) {
    if (!query) {
      return {
        replaced: 0,
        window: this.window(centerUtf16, maxChars, true, null),
        ...this.editResult(),
      };
    }
    const rep = normalizeEols(replacement || "");
    const needle = matchCase ? query : query.toLowerCase();
    const nlen = needle.length;
    const overlap = Math.max(0, nlen - 1);
    /** @type {Array<{from: number, to: number, insert: string}>} */
    const hits = [];
    let tail = "";
    let docPos = 0;
    let lastHitEnd = 0;
    for (let pi = 0; pi < this.pieces.length && hits.length < 100000; pi++) {
      const ps = this.pieceStr(this.pieces[pi]);
      const hay = tail ? tail + ps : ps;
      const hayStart = docPos - tail.length;
      const scan = matchCase ? hay : hay.toLowerCase();
      let idx = scan.indexOf(needle, 0);
      while (idx >= 0 && hits.length < 100000) {
        const hitFrom = hayStart + idx;
        const hitTo = hitFrom + nlen;
        if (hitFrom >= lastHitEnd) {
          lastHitEnd = hitTo;
          hits.push({ from: hitFrom, to: hitTo, insert: rep });
          idx = scan.indexOf(needle, idx + nlen);
        } else {
          idx = scan.indexOf(needle, idx + 1);
        }
      }
      tail = overlap > 0 ? hay.slice(Math.max(0, hay.length - overlap)) : "";
      docPos += ps.length;
    }
    if (hits.length > 0) this.applyEdits(hits);
    return {
      replaced: hits.length,
      window: this.window(Math.min(centerUtf16, this.totalUtf16), maxChars, true, null),
      ...this.editResult(),
    };
  }

  /**
   * Serialize pieces into ~1 MiB text chunks for streaming disk saves without
   * creating one giant concatenated string.
   * @param {number} startPiece
   */
  exportChunk(startPiece) {
    const encoder = new TextEncoder();
    let out = "";
    let i = startPiece;
    while (i < this.pieces.length && out.length < READ_CHUNK_BYTES) {
      let s = this.pieceStr(this.pieces[i]);
      if (this.crlf && this.pieces[i].newlines > 0) s = s.replace(/\n/g, "\r\n");
      out += s;
      i++;
    }
    const bytes = encoder.encode(out);
    return { bytes, nextPiece: i, done: i >= this.pieces.length };
  }

  /** Join full text (only used for explicit IndexedDB saves of scratch notes). */
  exportText() {
    /** @type {string[]} */
    const parts = [];
    for (let i = 0; i < this.pieces.length; i++) {
      let s = this.pieceStr(this.pieces[i]);
      if (this.crlf && this.pieces[i].newlines > 0) s = s.replace(/\n/g, "\r\n");
      parts.push(s);
    }
    return parts.join("");
  }

  markSaved() {
    this.dirty = false;
    this.cleanUndoDepth = this.undoStack.length;
  }
}

/** @type {Map<string, WorkerPieceDoc>} */
const sessions = new Map();
/** @type {Set<string>} */
const cancelledOpens = new Set();

/** @param {string} openId @param {number} loadedBytes @param {number} totalBytes */
function postProgress(openId, loadedBytes, totalBytes) {
  self.postMessage({ event: "progress", openId, loadedBytes, totalBytes });
}

/**
 * Push a normalized chunk into 64 KiB `originalChunks` without splitting pairs.
 * @param {string[]} chunks
 * @param {string} text
 */
function appendChunks(chunks, text) {
  let pos = 0;
  while (pos < text.length) {
    const end = safeBoundary(text, Math.min(text.length, pos + PIECE_CHARS));
    chunks.push(text.slice(pos, end));
    pos = end;
  }
}

/**
 * @param {File | Blob} file
 * @param {string} openId
 * @param {number} windowChars
 */
async function openFromFile(file, openId, windowChars) {
  const totalBytes = file.size;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const normState = { pendingCr: false, crlfCount: 0, lfCount: 0 };
  /** @type {string[]} */
  const chunks = [];
  let offset = 0;
  let lastEmit = 0;

  postProgress(openId, 0, totalBytes);

  while (offset < totalBytes) {
    if (cancelledOpens.has(openId)) {
      cancelledOpens.delete(openId);
      throw new Error("cancelled");
    }
    const end = Math.min(totalBytes, offset + READ_CHUNK_BYTES);
    const buf = await file.slice(offset, end).arrayBuffer();
    if (cancelledOpens.has(openId)) {
      cancelledOpens.delete(openId);
      throw new Error("cancelled");
    }
    const decoded = decoder.decode(buf, { stream: end < totalBytes });
    const normalized = normalizeStreamChunk(decoded, normState);
    if (normalized) appendChunks(chunks, normalized);
    offset = end;

    const now = performance.now();
    if (offset >= totalBytes || now - lastEmit >= PROGRESS_INTERVAL_MS) {
      lastEmit = now;
      postProgress(openId, offset, totalBytes);
    }
  }

  const tail = decoder.decode();
  let finalText = normalizeStreamChunk(tail, normState);
  if (normState.pendingCr) finalText += "\n";
  if (finalText) appendChunks(chunks, finalText);

  const crlf = normState.crlfCount > normState.lfCount;
  const doc = new WorkerPieceDoc(chunks, crlf, totalBytes);
  const sessionId = crypto.randomUUID();
  sessions.set(sessionId, doc);
  postProgress(openId, totalBytes, totalBytes);

  const initCap = doc.maxLineUtf16 > LONG_LINE_MARK ? Math.min(windowChars, 48 * 1024) : windowChars;
  return {
    sessionId,
    totalBytes: doc.totalBytes,
    totalUtf16: doc.totalUtf16,
    totalLines: doc.totalLines,
    maxLineUtf16: doc.maxLineUtf16,
    mtime: "lastModified" in file ? file.lastModified : Date.now(),
    crlf,
    firstLinePreview: doc.firstLinePreview(),
    window: doc.window(0, initCap, true, null),
  };
}

/**
 * @param {string} text
 * @param {string} openId
 * @param {number} windowChars
 */
async function openFromText(text, openId, windowChars) {
  const total = text.length;
  const normState = { pendingCr: false, crlfCount: 0, lfCount: 0 };
  /** @type {string[]} */
  const chunks = [];
  let pos = 0;
  let lastEmit = 0;
  const step = READ_CHUNK_BYTES;

  postProgress(openId, 0, total);
  while (pos < total) {
    if (cancelledOpens.has(openId)) {
      cancelledOpens.delete(openId);
      throw new Error("cancelled");
    }
    const end = safeBoundary(text, Math.min(total, pos + step));
    const slice = text.slice(pos, end);
    const normalized = normalizeStreamChunk(slice, normState);
    if (normalized) appendChunks(chunks, normalized);
    pos = end;

    const now = performance.now();
    if (pos >= total || now - lastEmit >= PROGRESS_INTERVAL_MS) {
      lastEmit = now;
      postProgress(openId, pos, total);
      // Yield inside the worker so cancel messages can be processed promptly.
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  if (normState.pendingCr) appendChunks(chunks, "\n");

  const crlf = normState.crlfCount > normState.lfCount;
  const doc = new WorkerPieceDoc(chunks, crlf, total);
  const sessionId = crypto.randomUUID();
  sessions.set(sessionId, doc);
  postProgress(openId, total, total);

  const initCap = doc.maxLineUtf16 > LONG_LINE_MARK ? Math.min(windowChars, 48 * 1024) : windowChars;
  return {
    sessionId,
    totalBytes: doc.totalBytes,
    totalUtf16: doc.totalUtf16,
    totalLines: doc.totalLines,
    maxLineUtf16: doc.maxLineUtf16,
    mtime: Date.now(),
    crlf,
    firstLinePreview: doc.firstLinePreview(),
    window: doc.window(0, initCap, true, null),
  };
}

self.addEventListener("message", async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  const { id, op } = msg;

  if (op === "cancel") {
    if (msg.openId) cancelledOpens.add(msg.openId);
    if (id) self.postMessage({ id, ok: true, result: true });
    return;
  }

  try {
    let result;
    /** @type {Transferable[]} */
    const transfer = [];

    if (op === "openFile") {
      result = await openFromFile(msg.file, msg.openId, msg.windowChars || 64 * 1024);
    } else if (op === "openText") {
      result = await openFromText(msg.text || "", msg.openId, msg.windowChars || 64 * 1024);
    } else if (op === "close") {
      sessions.delete(msg.sessionId);
      result = true;
    } else {
      const doc = sessions.get(msg.sessionId);
      if (!doc) throw new Error("no large-file session " + msg.sessionId);

      if (op === "window") {
        result = doc.window(
          msg.centerUtf16 ?? 0,
          msg.maxChars ?? 64 * 1024,
          msg.snapLine !== false,
          typeof msg.targetLine === "number" ? msg.targetLine : null
        );
      } else if (op === "edit") {
        result = doc.applyEdits(msg.edits || []);
      } else if (op === "undo") {
        result = doc.undo(msg.maxChars ?? 64 * 1024);
      } else if (op === "redo") {
        result = doc.redo(msg.maxChars ?? 64 * 1024);
      } else if (op === "search") {
        const myGen = ++doc.searchGen;
        result = doc.search(
          msg.query || "",
          Boolean(msg.matchCase),
          msg.fromUtf16 ?? 0,
          msg.direction ?? 1,
          msg.windowStart ?? 0,
          msg.windowEnd ?? 0,
          myGen
        );
      } else if (op === "replaceAll") {
        result = doc.replaceAll(
          msg.query || "",
          msg.replacement || "",
          Boolean(msg.matchCase),
          msg.centerUtf16 ?? 0,
          msg.maxChars ?? 64 * 1024
        );
      } else if (op === "exportChunk") {
        const chunk = doc.exportChunk(msg.startPiece ?? 0);
        transfer.push(chunk.bytes.buffer);
        result = chunk;
      } else if (op === "exportText") {
        result = doc.exportText();
      } else if (op === "markSaved") {
        doc.markSaved();
        result = true;
      } else if (op === "readRange") {
        const from = msg.fromUtf16 ?? 0;
        const to = Math.min(msg.toUtf16 ?? from, from + MAX_READ_RANGE);
        result = doc.slice(from, to);
      } else {
        throw new Error("unknown largefile op: " + op);
      }
    }

    self.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: err instanceof Error && err.message === "cancelled" ? "cancelled" : undefined,
    });
  }
});
