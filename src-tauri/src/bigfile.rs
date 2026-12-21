//! Large-file document engine for the desktop shell.
//!
//! Files above the page's large-file threshold stay in Rust inside a chunked
//! piece table instead of crossing Tauri JSON IPC as 50+ MB strings into
//! CodeMirror 6. The page only ever receives small viewport windows (typically
//! 32-128 KB) and sends tiny edit deltas back, keeping UI open, scroll, typing,
//! search, undo/redo, and atomic saves non-blocking on 55+ MB single-line JSON
//! and multi-hundred-MB logs alike.

use std::collections::HashMap;
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use fs_err as fs;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, State, WebviewWindow};

use crate::bigfile_lang;
use crate::disk::{self, Disk, DiskError};

/// Read buffer size while streaming a file from disk (1 MiB).
const READ_CHUNK_BYTES: usize = 1024 * 1024;
/// Target byte size of each initial piece in the piece table (64 KiB).
/// Keeping pieces around 64 KiB makes random-access offset/line lookup walk
/// ~900 tiny piece headers for a 55 MB file (microseconds) and scan at most
/// one 64 KiB slice for exact UTF-16 / newline boundaries.
const INITIAL_PIECE_BYTES: usize = 64 * 1024;
/// Maximum distance to snap a window boundary to a newline. Lines longer than
/// this (for example a 57 MB single-line JSON file) are windowed mid-line.
const LINE_SNAP_LIMIT: usize = 4096;
/// Line length above which a window is flagged as containing a long line so
/// the UI can choose a tighter wrap window and horizontal/vertical helpers.
const LONG_LINE_MARK: usize = 8192;
/// Minimum interval between progress notifications sent to the webview.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(30);
/// Cap total match counting so searching `"a"` in 55 MB stays instant.
const MAX_SEARCH_COUNT: usize = 10_000;
/// Cap per-window highlight spans sent to CodeMirror.
const MAX_WINDOW_HIGHLIGHTS: usize = 2_000;
/// Coalesce consecutive single-character edits within this window into one undo step.
const UNDO_COALESCE_MS: u64 = 600;
/// Maximum undo history entries kept per session.
const MAX_UNDO_ENTRIES: usize = 500;
/// Maximum UTF-16 units returned by `bigfile_read_range`.
const MAX_READ_RANGE: usize = 1024 * 1024;

static SESSION_TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Source {
    Original,
    Add,
}

#[derive(Debug, Clone, Copy)]
struct Piece {
    source: Source,
    byte_start: usize,
    byte_len: usize,
    /// Exact UTF-16 code unit count (matches JS string / CodeMirror positions).
    /// When `utf16_len == byte_len`, every byte in the piece is ASCII and
    /// byte offsets equal UTF-16 offsets in O(1).
    utf16_len: usize,
    /// Exact count of `'\n'` bytes in this piece.
    newlines: usize,
}

/// One atomic edit step recorded for undo/redo. Applying `ops` in forward order
/// reverses the edit (each op replaces `[pos, pos + remove_utf16)` with `insert`).
#[derive(Debug, Clone)]
struct EditOp {
    pos: usize,
    remove_utf16: usize,
    insert: String,
}

#[derive(Debug, Clone)]
struct EditUndoEntry {
    /// Inverse operations to restore the previous state.
    undo_ops: Vec<EditOp>,
    /// Forward operations to re-apply on redo.
    redo_ops: Vec<EditOp>,
    /// Selection after undoing.
    before_cursor: usize,
    /// Selection after redoing.
    after_cursor: usize,
    timestamp_ms: u64,
    coalesceable: bool,
}

/// Zero-copy pointer-swap snapshot for whole-document format undo/redo.
/// Holds only the *inactive* buffer so active + undo never duplicates either copy.
#[derive(Debug)]
struct DocSnapshot {
    alt_original: String,
    alt_add_buf: String,
    alt_pieces: Vec<Piece>,
    alt_max_line_utf16: usize,
    before_cursor: usize,
    after_cursor: usize,
}

#[derive(Debug)]
enum UndoEntry {
    Edits(EditUndoEntry),
    Snapshot(DocSnapshot),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextEdit {
    pub from: usize,
    pub to: usize,
    pub insert: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSlice {
    pub text: String,
    pub window_start: usize,
    pub window_end: usize,
    pub start_line: usize,
    pub start_col: usize,
    pub total_utf16: usize,
    pub total_lines: usize,
    pub total_bytes: usize,
    pub max_line_utf16: usize,
    pub dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    pub is_long_line: bool,
    pub start_lex_state: u8,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatResult {
    pub changed: bool,
    pub window: WindowSlice,
    pub total_utf16: usize,
    pub total_lines: usize,
    pub total_bytes: usize,
    pub max_line_utf16: usize,
    pub dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    pub session_id: String,
    pub total_bytes: usize,
    pub total_utf16: usize,
    pub total_lines: usize,
    pub max_line_utf16: usize,
    pub mtime: f64,
    pub crlf: bool,
    pub first_line_preview: String,
    pub window: WindowSlice,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditResult {
    pub total_utf16: usize,
    pub total_lines: usize,
    pub total_bytes: usize,
    pub dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoRedoResult {
    pub ok: bool,
    pub cursor_utf16: usize,
    pub window: Option<WindowSlice>,
    pub total_utf16: usize,
    pub total_lines: usize,
    pub total_bytes: usize,
    pub dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchRange {
    pub from: usize,
    pub to: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub query: String,
    pub total_matches: usize,
    pub capped: bool,
    pub active_index: Option<usize>,
    pub active_match: Option<MatchRange>,
    pub window_matches: Vec<MatchRange>,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceAllResult {
    pub replaced: usize,
    pub window: WindowSlice,
    pub total_utf16: usize,
    pub total_lines: usize,
    pub total_bytes: usize,
    pub dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    pub mtime: f64,
    pub total_bytes: usize,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Exact `(utf16_len, newlines)` of a valid UTF-8 string slice.
/// Pure-ASCII slices run in one tight byte loop; UTF-8 non-ASCII slices count
/// lead bytes (with 4-byte astral sequences contributing 2 UTF-16 code units).
fn scan_stats(s: &str) -> (usize, usize) {
    let bytes = s.as_bytes();
    let mut newlines = 0usize;
    let mut non_ascii = false;
    for &b in bytes {
        if b == b'\n' {
            newlines += 1;
        } else if b >= 0x80 {
            non_ascii = true;
        }
    }
    if !non_ascii {
        return (bytes.len(), newlines);
    }
    let mut utf16 = 0usize;
    for &b in bytes {
        if (b & 0xC0) != 0x80 {
            utf16 += 1 + usize::from(b >= 0xF0);
        }
    }
    (utf16, newlines)
}

/// Convert a UTF-16 offset within `s` into the nearest UTF-8 byte boundary.
/// When `s.len() == piece_utf16` (pure ASCII), this is O(1) identity.
fn utf16_to_byte(s: &str, piece_utf16: usize, rel_utf16: usize) -> usize {
    if rel_utf16 == 0 {
        return 0;
    }
    if rel_utf16 >= piece_utf16 {
        return s.len();
    }
    if s.len() == piece_utf16 {
        return rel_utf16;
    }
    let mut acc = 0usize;
    for (idx, ch) in s.char_indices() {
        let w = ch.len_utf16();
        if acc + w > rel_utf16 {
            return idx;
        }
        acc += w;
        if acc == rel_utf16 {
            return idx + ch.len_utf8();
        }
    }
    s.len()
}

/// Normalize `\r\n` and standalone `\r` to `\n` in a string edit so piece-table
/// offsets stay 1-to-1 with CodeMirror 6 (which always normalizes line breaks).
fn normalize_eols(s: &str) -> String {
    if !s.as_bytes().contains(&b'\r') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(c);
        }
    }
    out
}

/// Length of an incomplete UTF-8 character sequence at the end of `buf` (0..=3),
/// so streaming chunked reads never split a valid multi-byte character.
fn trailing_incomplete_utf8(buf: &[u8]) -> usize {
    let len = buf.len();
    if len == 0 {
        return 0;
    }
    // Walk back up to 3 bytes looking for a UTF-8 leading byte.
    let start = len.saturating_sub(3);
    for i in (start..len).rev() {
        let b = buf[i];
        if b < 0x80 {
            return 0;
        }
        if (b & 0xC0) != 0x80 {
            let expected = if (b & 0xE0) == 0xC0 {
                2
            } else if (b & 0xF0) == 0xE0 {
                3
            } else if (b & 0xF8) == 0xF0 {
                4
            } else {
                // Invalid lead byte: let from_utf8_lossy replace it right away.
                return 0;
            };
            let avail = len - i;
            return if avail < expected { avail } else { 0 };
        }
    }
    0
}

/// Append a valid UTF-8 chunk into `dest`, normalizing `\r\n` and `\r` to `\n`
/// while carrying a trailing `\r` across chunk boundaries via `pending_cr`.
fn append_normalized(
    dest: &mut String,
    chunk: &str,
    pending_cr: &mut bool,
    crlf_count: &mut usize,
    lf_only_count: &mut usize,
) {
    let bytes = chunk.as_bytes();
    let mut start = 0usize;
    if *pending_cr {
        *pending_cr = false;
        if bytes.first() == Some(&b'\n') {
            *crlf_count += 1;
            dest.push('\n');
            start = 1;
        } else {
            dest.push('\n');
        }
    }
    if start >= bytes.len() {
        return;
    }
    let rest = &chunk[start..];
    if !rest.as_bytes().contains(&b'\r') {
        for &b in rest.as_bytes() {
            if b == b'\n' {
                *lf_only_count += 1;
            }
        }
        dest.push_str(rest);
        return;
    }
    let rbytes = rest.as_bytes();
    let mut seg_start = 0usize;
    let mut i = 0usize;
    while i < rbytes.len() {
        match rbytes[i] {
            b'\r' => {
                if i > seg_start {
                    dest.push_str(&rest[seg_start..i]);
                }
                if i + 1 < rbytes.len() {
                    if rbytes[i + 1] == b'\n' {
                        *crlf_count += 1;
                        dest.push('\n');
                        i += 2;
                    } else {
                        dest.push('\n');
                        i += 1;
                    }
                    seg_start = i;
                } else {
                    *pending_cr = true;
                    seg_start = rbytes.len();
                    break;
                }
            }
            b'\n' => {
                *lf_only_count += 1;
                i += 1;
            }
            _ => i += 1,
        }
    }
    if seg_start < rbytes.len() {
        dest.push_str(&rest[seg_start..]);
    }
}

/// Build ~64 KiB UTF-8-aligned pieces and line statistics from a normalized string.
fn build_pieces(original: &str) -> (Vec<Piece>, usize, usize, usize) {
    let mut pieces = Vec::with_capacity((original.len() / INITIAL_PIECE_BYTES).max(1) + 1);
    let mut total_utf16 = 0usize;
    let mut total_newlines = 0usize;
    let mut max_line_utf16 = 0usize;
    let mut cur_line_utf16 = 0usize;

    let len = original.len();
    let mut pos = 0usize;
    while pos < len {
        let mut end = (pos + INITIAL_PIECE_BYTES).min(len);
        while end < len && !original.is_char_boundary(end) {
            end += 1;
        }
        let slice = &original[pos..end];
        let (u16_len, nl) = scan_stats(slice);
        // Track longest line length cheaply using the already-computed stats.
        if nl == 0 {
            cur_line_utf16 += u16_len;
            if cur_line_utf16 > max_line_utf16 {
                max_line_utf16 = cur_line_utf16;
            }
        } else {
            let sbytes = slice.as_bytes();
            let is_ascii = slice.len() == u16_len;
            let mut seg_start = 0usize;
            for (i, &b) in sbytes.iter().enumerate() {
                if b == b'\n' {
                    let part = if is_ascii {
                        i - seg_start
                    } else {
                        scan_stats(&slice[seg_start..i]).0
                    };
                    cur_line_utf16 += part;
                    if cur_line_utf16 > max_line_utf16 {
                        max_line_utf16 = cur_line_utf16;
                    }
                    cur_line_utf16 = 0;
                    seg_start = i + 1;
                }
            }
            if seg_start < sbytes.len() {
                let tail = if is_ascii {
                    sbytes.len() - seg_start
                } else {
                    scan_stats(&slice[seg_start..]).0
                };
                cur_line_utf16 = tail;
                if cur_line_utf16 > max_line_utf16 {
                    max_line_utf16 = cur_line_utf16;
                }
            }
        }

        pieces.push(Piece {
            source: Source::Original,
            byte_start: pos,
            byte_len: end - pos,
            utf16_len: u16_len,
            newlines: nl,
        });
        total_utf16 += u16_len;
        total_newlines += nl;
        pos = end;
    }

    (pieces, total_utf16, total_newlines + 1, max_line_utf16)
}

/// Core piece-table document. Holds the full file text plus an append-only
/// edit buffer and a vector of ~64 KiB UTF-8-aligned pieces.
pub struct PieceDoc {
    original: String,
    add_buf: String,
    pieces: Vec<Piece>,
    total_bytes: usize,
    total_utf16: usize,
    total_lines: usize,
    max_line_utf16: usize,
    crlf: bool,
    dirty: bool,
    undo_stack: Vec<UndoEntry>,
    redo_stack: Vec<UndoEntry>,
    clean_undo_depth: Option<usize>,
    /// Normalized language family currently cached in `lex_states`.
    lex_lang: String,
    /// Lazy per-piece end lexical states (`lex_states[i]` = state after `pieces[i]`).
    /// Computed only up to the furthest viewed piece and truncated on edit.
    lex_states: Vec<u8>,
}

impl PieceDoc {
    /// Build a piece table from an already-normalized UTF-8 string.
    pub fn from_normalized(original: String, crlf: bool) -> Self {
        let (pieces, total_utf16, total_lines, max_line_utf16) = build_pieces(&original);
        let total_bytes = original.len();
        Self {
            original,
            add_buf: String::new(),
            pieces,
            total_bytes,
            total_utf16,
            total_lines,
            max_line_utf16,
            crlf,
            dirty: false,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
            clean_undo_depth: Some(0),
            lex_lang: String::new(),
            lex_states: Vec::new(),
        }
    }

    /// Stream a file from disk in chunks with cancellation and progress reporting.
    pub fn load_from_path<F>(
        path: &Path,
        cancelled: &AtomicBool,
        mut on_progress: F,
    ) -> Result<(Self, f64), DiskError>
    where
        F: FnMut(u64, u64),
    {
        let meta = fs::metadata(path).map_err(|err| DiskError::io(err, path))?;
        let total_file_bytes = meta.len();
        let mtime = meta.modified().map(disk::ms_of).unwrap_or(0.0);

        let mut file = fs::File::open(path).map_err(|err| DiskError::io(err, path))?;
        let cap = usize::try_from(total_file_bytes).unwrap_or(0);
        let mut original = String::with_capacity(cap);

        let mut buf = vec![0u8; READ_CHUNK_BYTES];
        let mut carry = [0u8; 4];
        let mut carry_len = 0usize;
        let mut pending_cr = false;
        let mut crlf_count = 0usize;
        let mut lf_only_count = 0usize;
        let mut bytes_read = 0u64;

        on_progress(0, total_file_bytes);

        loop {
            if cancelled.load(Ordering::Relaxed) {
                return Err(DiskError::new("cancelled", "file load cancelled"));
            }
            if carry_len > 0 {
                buf[..carry_len].copy_from_slice(&carry[..carry_len]);
            }
            let n = file
                .read(&mut buf[carry_len..])
                .map_err(|err| DiskError::io(err, path))?;
            if n == 0 {
                if carry_len > 0 {
                    let tail = String::from_utf8_lossy(&buf[..carry_len]);
                    append_normalized(
                        &mut original,
                        &tail,
                        &mut pending_cr,
                        &mut crlf_count,
                        &mut lf_only_count,
                    );
                }
                if pending_cr {
                    original.push('\n');
                }
                break;
            }
            bytes_read += n as u64;
            let total = carry_len + n;
            let incomplete = trailing_incomplete_utf8(&buf[..total]);
            let valid_end = total - incomplete;
            if incomplete > 0 {
                carry[..incomplete].copy_from_slice(&buf[valid_end..total]);
            }
            carry_len = incomplete;

            let slice = &buf[..valid_end];
            match std::str::from_utf8(slice) {
                Ok(s) => append_normalized(
                    &mut original,
                    s,
                    &mut pending_cr,
                    &mut crlf_count,
                    &mut lf_only_count,
                ),
                Err(_) => {
                    let lossy = String::from_utf8_lossy(slice);
                    append_normalized(
                        &mut original,
                        &lossy,
                        &mut pending_cr,
                        &mut crlf_count,
                        &mut lf_only_count,
                    );
                }
            }
            on_progress(bytes_read.min(total_file_bytes), total_file_bytes);
        }

        if cancelled.load(Ordering::Relaxed) {
            return Err(DiskError::new("cancelled", "file load cancelled"));
        }

        let crlf = crlf_count > lf_only_count;
        let doc = Self::from_normalized(original, crlf);
        on_progress(total_file_bytes, total_file_bytes);
        Ok((doc, mtime))
    }

    fn piece_str(&self, p: Piece) -> &str {
        match p.source {
            Source::Original => &self.original[p.byte_start..p.byte_start + p.byte_len],
            Source::Add => &self.add_buf[p.byte_start..p.byte_start + p.byte_len],
        }
    }

    fn make_piece(&self, source: Source, byte_start: usize, byte_len: usize) -> Piece {
        let s = match source {
            Source::Original => &self.original[byte_start..byte_start + byte_len],
            Source::Add => &self.add_buf[byte_start..byte_start + byte_len],
        };
        let (utf16_len, newlines) = scan_stats(s);
        Piece {
            source,
            byte_start,
            byte_len,
            utf16_len,
            newlines,
        }
    }

    /// Bounded first-line preview (at most 120 chars), matching vrtti's title rules.
    pub fn first_line_preview(&self) -> String {
        let head = self.slice_utf16(0, 256.min(self.total_utf16));
        for line in head.split('\n') {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                return trimmed.chars().take(120).collect();
            }
        }
        String::new()
    }

    /// Extract `[from_utf16, to_utf16)` into a String.
    pub fn slice_utf16(&self, from_utf16: usize, to_utf16: usize) -> String {
        let from = from_utf16.min(self.total_utf16);
        let to = to_utf16.min(self.total_utf16);
        if to <= from {
            return String::new();
        }
        let mut out = String::with_capacity((to - from).min(256 * 1024));
        let mut acc = 0usize;
        for &p in &self.pieces {
            let p_end = acc + p.utf16_len;
            if p_end <= from {
                acc = p_end;
                continue;
            }
            if acc >= to {
                break;
            }
            let s = self.piece_str(p);
            let rel_start = from.saturating_sub(acc);
            let rel_end = (to - acc).min(p.utf16_len);
            let b_start = utf16_to_byte(s, p.utf16_len, rel_start);
            let b_end = utf16_to_byte(s, p.utf16_len, rel_end);
            if b_end > b_start {
                out.push_str(&s[b_start..b_end]);
            }
            acc = p_end;
        }
        out
    }

    /// Snap a UTF-16 offset onto a valid Unicode scalar boundary (never mid-surrogate).
    fn align_utf16(&self, offset: usize) -> usize {
        let target = offset.min(self.total_utf16);
        let mut acc = 0usize;
        for &p in &self.pieces {
            let p_end = acc + p.utf16_len;
            if target < p_end {
                let s = self.piece_str(p);
                let rel = target - acc;
                let b = utf16_to_byte(s, p.utf16_len, rel);
                let aligned_rel = if s.len() == p.utf16_len {
                    b
                } else {
                    scan_stats(&s[..b]).0
                };
                return acc + aligned_rel;
            }
            acc = p_end;
        }
        self.total_utf16
    }

    /// Exact 1-based `(line, col)` in UTF-16 code units at `offset_utf16`.
    pub fn line_col_at_utf16(&self, offset_utf16: usize) -> (usize, usize) {
        let target = offset_utf16.min(self.total_utf16);
        if self.pieces.is_empty() || target == 0 {
            return (1, 1);
        }
        let mut acc_u16 = 0usize;
        let mut acc_nl = 0usize;
        let mut hit_idx = self.pieces.len() - 1;
        let mut hit_rel = self.pieces[hit_idx].utf16_len;

        for (i, &p) in self.pieces.iter().enumerate() {
            if acc_u16 + p.utf16_len >= target {
                hit_idx = i;
                hit_rel = target - acc_u16;
                break;
            }
            acc_u16 += p.utf16_len;
            acc_nl += p.newlines;
        }

        let p = self.pieces[hit_idx];
        let s = self.piece_str(p);
        let b = utf16_to_byte(s, p.utf16_len, hit_rel);
        let prefix = &s[..b];
        let mut nl_in_prefix = 0usize;
        let mut last_nl: Option<usize> = None;
        for (idx, &ch) in prefix.as_bytes().iter().enumerate() {
            if ch == b'\n' {
                nl_in_prefix += 1;
                last_nl = Some(idx);
            }
        }
        let line = acc_nl + nl_in_prefix + 1;
        if let Some(nl_byte) = last_nl {
            let tail = &prefix[nl_byte + 1..];
            let col_u16 = if s.len() == p.utf16_len {
                tail.len()
            } else {
                scan_stats(tail).0
            };
            return (line, col_u16 + 1);
        }

        // No newline before `b` in this piece; walk backward across piece headers
        // until a piece containing a newline (microseconds even on 55 MB 1-line).
        let mut col_u16 = if s.len() == p.utf16_len {
            b
        } else {
            scan_stats(prefix).0
        };
        for prev_idx in (0..hit_idx).rev() {
            let prev = self.pieces[prev_idx];
            if prev.newlines == 0 {
                col_u16 += prev.utf16_len;
                continue;
            }
            let ps = self.piece_str(prev);
            if let Some(nl_byte) = ps.as_bytes().iter().rposition(|&c| c == b'\n') {
                let tail = &ps[nl_byte + 1..];
                col_u16 += if ps.len() == prev.utf16_len {
                    tail.len()
                } else {
                    scan_stats(tail).0
                };
            }
            break;
        }
        (line, col_u16 + 1)
    }

    /// Exact UTF-16 offset of the start of 1-based `line_no` (clamped).
    pub fn utf16_at_line(&self, line_no: usize) -> usize {
        if line_no <= 1 || self.pieces.is_empty() {
            return 0;
        }
        let need_nl = (line_no - 1).min(self.total_lines.saturating_sub(1));
        if need_nl == 0 {
            return 0;
        }
        let mut acc_u16 = 0usize;
        let mut acc_nl = 0usize;
        for &p in &self.pieces {
            if acc_nl + p.newlines >= need_nl {
                let s = self.piece_str(p);
                let mut rem = need_nl - acc_nl;
                for (i, &b) in s.as_bytes().iter().enumerate() {
                    if b == b'\n' {
                        rem -= 1;
                        if rem == 0 {
                            let prefix_u16 = if s.len() == p.utf16_len {
                                i + 1
                            } else {
                                scan_stats(&s[..i + 1]).0
                            };
                            return acc_u16 + prefix_u16;
                        }
                    }
                }
            }
            acc_u16 += p.utf16_len;
            acc_nl += p.newlines;
        }
        self.total_utf16
    }

    /// Compute the exact 1-byte lexical state at `offset_utf16` for `lang`,
    /// lazily caching piece end states up to the piece holding `offset_utf16`.
    /// Opening at offset 0 scans zero pieces.
    pub fn lex_state_at_utf16(&mut self, lang: &str, offset_utf16: usize) -> u8 {
        let family = bigfile_lang::normalize_lex_lang(lang);
        if family.is_empty() || offset_utf16 == 0 || self.pieces.is_empty() {
            return bigfile_lang::LEX_NORMAL;
        }
        let target = offset_utf16.min(self.total_utf16);
        if self.lex_lang != family {
            self.lex_lang.clear();
            self.lex_lang.push_str(family);
            self.lex_states.clear();
        }

        let mut acc_u16 = 0usize;
        let mut hit_idx = self.pieces.len() - 1;
        let mut hit_rel = self.pieces[hit_idx].utf16_len;
        for (i, &p) in self.pieces.iter().enumerate() {
            if acc_u16 + p.utf16_len >= target {
                hit_idx = i;
                hit_rel = target - acc_u16;
                break;
            }
            acc_u16 += p.utf16_len;
        }

        while self.lex_states.len() < hit_idx {
            let idx = self.lex_states.len();
            let prev = if idx == 0 {
                bigfile_lang::LEX_NORMAL
            } else {
                self.lex_states[idx - 1]
            };
            let s = self.piece_str(self.pieces[idx]);
            let next = bigfile_lang::advance_lex_state(family, prev, s);
            self.lex_states.push(next);
        }

        let entry = if hit_idx == 0 {
            bigfile_lang::LEX_NORMAL
        } else {
            self.lex_states[hit_idx - 1]
        };
        if hit_rel == 0 {
            return entry;
        }
        let p = self.pieces[hit_idx];
        let s = self.piece_str(p);
        let b = utf16_to_byte(s, p.utf16_len, hit_rel);
        bigfile_lang::advance_lex_state(family, entry, &s[..b])
    }

    /// Compare `other` against the piece table without flattening the piece table.
    fn equals_str(&self, other: &str) -> bool {
        if other.len() != self.total_bytes {
            return false;
        }
        let mut pos = 0usize;
        for &p in &self.pieces {
            let s = self.piece_str(p);
            if &other.as_bytes()[pos..pos + s.len()] != s.as_bytes() {
                return false;
            }
            pos += s.len();
        }
        pos == other.len()
    }

    /// Extract a window around `center_utf16` (or starting at `line_no` if given).
    pub fn window(
        &mut self,
        center_utf16: usize,
        max_chars: usize,
        snap_line: bool,
        target_line: Option<usize>,
        lex_lang: Option<&str>,
    ) -> WindowSlice {
        let cap = max_chars.clamp(4096, 256 * 1024);
        let center = match target_line {
            Some(ln) => self.utf16_at_line(ln),
            None => center_utf16.min(self.total_utf16),
        };
        let half = cap / 2;
        let mut win_start = if target_line.is_some() {
            center.saturating_sub(cap / 4)
        } else if center <= half {
            0
        } else if center + half >= self.total_utf16 {
            self.total_utf16.saturating_sub(cap)
        } else {
            center - half
        };
        let mut win_end = (win_start + cap).min(self.total_utf16);

        if snap_line && self.total_utf16 > 0 {
            if win_start > 0 {
                let look_from = win_start.saturating_sub(LINE_SNAP_LIMIT);
                let back = self.slice_utf16(look_from, win_start);
                if let Some(rel_nl_byte) = back.as_bytes().iter().rposition(|&b| b == b'\n') {
                    let delta = scan_stats(&back[..rel_nl_byte + 1]).0;
                    win_start = look_from + delta;
                }
            }
            if win_end < self.total_utf16 {
                let look_to = (win_end + LINE_SNAP_LIMIT).min(self.total_utf16);
                let fwd = self.slice_utf16(win_end, look_to);
                if let Some(rel_nl_byte) = fwd.as_bytes().iter().position(|&b| b == b'\n') {
                    let delta = scan_stats(&fwd[..rel_nl_byte]).0;
                    win_end += delta;
                }
            }
        }

        win_start = self.align_utf16(win_start);
        win_end = self.align_utf16(win_end).max(win_start);

        let text = self.slice_utf16(win_start, win_end);
        let actual_u16 = scan_stats(&text).0;
        let win_end = win_start + actual_u16;
        let (start_line, start_col) = self.line_col_at_utf16(win_start);
        let start_lex_state = match lex_lang {
            Some(lang) if !lang.is_empty() => self.lex_state_at_utf16(lang, win_start),
            _ => bigfile_lang::LEX_NORMAL,
        };

        let mut max_in_win = 0usize;
        for seg in text.split('\n') {
            if seg.len() > max_in_win {
                max_in_win = seg.len();
            }
        }
        // Scope long-line window sizing to the visible window itself so one
        // long JSON string elsewhere in a 500k-line file does not shrink every
        // normal window.
        let is_long_line = start_col > 1 || max_in_win > LONG_LINE_MARK;

        WindowSlice {
            text,
            window_start: win_start,
            window_end: win_end,
            start_line,
            start_col,
            total_utf16: self.total_utf16,
            total_lines: self.total_lines,
            total_bytes: self.total_bytes,
            max_line_utf16: self.max_line_utf16,
            dirty: self.dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
            is_long_line,
            start_lex_state,
        }
    }

    /// Low-level single replacement `[from_utf16, to_utf16)` -> `insert` (already normalized).
    fn replace_raw(&mut self, from_utf16: usize, to_utf16: usize, insert: &str) {
        let from = from_utf16.min(self.total_utf16);
        let to = to_utf16.min(self.total_utf16).max(from);
        if from == to && insert.is_empty() {
            return;
        }

        let mut next_pieces: Vec<Piece> = Vec::with_capacity(self.pieces.len() + 2);
        let mut acc = 0usize;
        let mut inserted = false;
        let mut first_dirty: Option<usize> = None;

        let new_piece = if !insert.is_empty() {
            let byte_start = self.add_buf.len();
            self.add_buf.push_str(insert);
            Some(self.make_piece(Source::Add, byte_start, insert.len()))
        } else {
            None
        };

        let push_coalesced = |out: &mut Vec<Piece>, p: Piece| {
            if p.byte_len == 0 {
                return;
            }
            if let Some(last) = out.last_mut() {
                if last.source == p.source
                    && last.byte_start + last.byte_len == p.byte_start
                    && last.byte_len + p.byte_len <= INITIAL_PIECE_BYTES
                {
                    last.byte_len += p.byte_len;
                    last.utf16_len += p.utf16_len;
                    last.newlines += p.newlines;
                    return;
                }
            }
            out.push(p);
        };

        for &p in &self.pieces {
            let p_start = acc;
            let p_end = acc + p.utf16_len;
            acc = p_end;

            if p_end <= from {
                push_coalesced(&mut next_pieces, p);
                continue;
            }
            if first_dirty.is_none() {
                // Back up one piece so any coalescing into the preceding piece
                // never leaves a stale cached lexical state behind.
                first_dirty = Some(next_pieces.len().saturating_sub(1));
            }
            if p_start >= to {
                if !inserted {
                    if let Some(np) = new_piece {
                        push_coalesced(&mut next_pieces, np);
                    }
                    inserted = true;
                }
                push_coalesced(&mut next_pieces, p);
                continue;
            }

            // Piece overlaps [from, to].
            let s = self.piece_str(p);
            let mut left_piece = None;
            let mut right_piece = None;
            if from > p_start {
                let rel = from - p_start;
                let cut_b = utf16_to_byte(s, p.utf16_len, rel);
                if cut_b > 0 {
                    left_piece = Some(self.make_piece(p.source, p.byte_start, cut_b));
                }
            }
            if to < p_end {
                let rel = to - p_start;
                let cut_b = utf16_to_byte(s, p.utf16_len, rel);
                if cut_b < p.byte_len {
                    right_piece = Some(self.make_piece(
                        p.source,
                        p.byte_start + cut_b,
                        p.byte_len - cut_b,
                    ));
                }
            }

            if let Some(lp) = left_piece {
                push_coalesced(&mut next_pieces, lp);
            }
            if !inserted {
                if let Some(np) = new_piece {
                    push_coalesced(&mut next_pieces, np);
                }
                inserted = true;
            }
            if let Some(rp) = right_piece {
                push_coalesced(&mut next_pieces, rp);
            }
        }

        if !inserted {
            if first_dirty.is_none() {
                first_dirty = Some(next_pieces.len().saturating_sub(1));
            }
            if let Some(np) = new_piece {
                push_coalesced(&mut next_pieces, np);
            }
        }

        self.pieces = next_pieces;
        if let Some(dirty_idx) = first_dirty {
            self.lex_states.truncate(dirty_idx);
        }
        self.recompute_totals();
    }

    fn recompute_totals(&mut self) {
        let mut bytes = 0usize;
        let mut utf16 = 0usize;
        let mut nl = 0usize;
        for &p in &self.pieces {
            bytes += p.byte_len;
            utf16 += p.utf16_len;
            nl += p.newlines;
        }
        self.total_bytes = bytes;
        self.total_utf16 = utf16;
        self.total_lines = nl + 1;
    }

    /// Apply a batch of pre-edit-coordinate changes (CodeMirror `ChangeSet` order)
    /// and record one undo entry.
    pub fn apply_edits(&mut self, edits: &[TextEdit]) -> EditResult {
        if edits.is_empty() {
            return self.edit_result();
        }
        // Sort ascending by `from` so sequential cumulative delta matches ChangeSet.
        let mut sorted: Vec<&TextEdit> = edits.iter().collect();
        sorted.sort_by_key(|e| (e.from, e.to));

        let mut undo_ops: Vec<EditOp> = Vec::with_capacity(sorted.len());
        let mut redo_ops: Vec<EditOp> = Vec::with_capacity(sorted.len());
        let mut delta: isize = 0;
        let mut before_cursor = 0usize;
        let mut after_cursor = 0usize;

        for (i, edit) in sorted.iter().enumerate() {
            let cur_from = (edit.from as isize + delta).max(0) as usize;
            let cur_to = (edit.to as isize + delta).max(cur_from as isize) as usize;
            let cur_from = cur_from.min(self.total_utf16);
            let cur_to = cur_to.min(self.total_utf16);
            let removed = self.slice_utf16(cur_from, cur_to);
            let removed_u16 = scan_stats(&removed).0;
            let ins = normalize_eols(&edit.insert);
            let ins_u16 = scan_stats(&ins).0;

            if i == 0 {
                before_cursor = cur_from + removed_u16;
            }
            self.replace_raw(cur_from, cur_to, &ins);
            after_cursor = cur_from + ins_u16;

            redo_ops.push(EditOp {
                pos: cur_from,
                remove_utf16: removed_u16,
                insert: ins,
            });
            undo_ops.push(EditOp {
                pos: cur_from,
                remove_utf16: ins_u16,
                insert: removed,
            });
            delta += ins_u16 as isize - removed_u16 as isize;
        }
        // Undo replays ops in reverse order so earlier offsets stay valid.
        undo_ops.reverse();

        let now = now_ms();
        let single_op = redo_ops.len() == 1;
        let coalesceable = single_op
            && ((redo_ops[0].remove_utf16 == 0 && redo_ops[0].insert.chars().count() == 1 && redo_ops[0].insert != "\n")
                || (redo_ops[0].insert.is_empty() && redo_ops[0].remove_utf16 == 1));

        self.redo_stack.clear();
        if self.clean_undo_depth.is_some_and(|d| d > self.undo_stack.len()) {
            self.clean_undo_depth = None;
        }

        let mut merged = false;
        if coalesceable {
            if let Some(UndoEntry::Edits(top)) = self.undo_stack.last_mut() {
                if top.coalesceable
                    && now.saturating_sub(top.timestamp_ms) <= UNDO_COALESCE_MS
                    && top.redo_ops.len() == 1
                    && top.undo_ops.len() == 1
                {
                    let cur = &redo_ops[0];
                    let prev = &mut top.redo_ops[0];
                    let prev_u = &mut top.undo_ops[0];
                    // Coalesce sequential typing at the end of the previous insert.
                    if cur.remove_utf16 == 0
                        && prev.remove_utf16 == 0
                        && cur.pos == prev.pos + scan_stats(&prev.insert).0
                    {
                        prev.insert.push_str(&cur.insert);
                        prev_u.remove_utf16 += scan_stats(&cur.insert).0;
                        top.after_cursor = after_cursor;
                        top.timestamp_ms = now;
                        merged = true;
                    } else if cur.insert.is_empty()
                        && prev.insert.is_empty()
                        && cur.pos + cur.remove_utf16 == prev.pos
                    {
                        // Coalesce sequential Backspace presses.
                        prev.pos = cur.pos;
                        prev.remove_utf16 += cur.remove_utf16;
                        prev_u.pos = cur.pos;
                        let mut combined = undo_ops[0].insert.clone();
                        combined.push_str(&prev_u.insert);
                        prev_u.insert = combined;
                        top.after_cursor = after_cursor;
                        top.timestamp_ms = now;
                        merged = true;
                    }
                }
            }
        }

        if !merged {
            self.undo_stack.push(UndoEntry::Edits(EditUndoEntry {
                undo_ops,
                redo_ops,
                before_cursor,
                after_cursor,
                timestamp_ms: now,
                coalesceable,
            }));
            if self.undo_stack.len() > MAX_UNDO_ENTRIES {
                let drop_n = self.undo_stack.len() - MAX_UNDO_ENTRIES;
                self.undo_stack.drain(0..drop_n);
                self.clean_undo_depth = self.clean_undo_depth.and_then(|d| d.checked_sub(drop_n));
            }
        }

        self.dirty = self.clean_undo_depth != Some(self.undo_stack.len());
        self.edit_result()
    }

    /// Swap the active document buffers with a whole-doc snapshot in O(1).
    fn swap_snapshot(&mut self, snap: &mut DocSnapshot) {
        std::mem::swap(&mut self.original, &mut snap.alt_original);
        std::mem::swap(&mut self.add_buf, &mut snap.alt_add_buf);
        std::mem::swap(&mut self.pieces, &mut snap.alt_pieces);
        std::mem::swap(&mut self.max_line_utf16, &mut snap.alt_max_line_utf16);
        self.lex_states.clear();
        self.recompute_totals();
    }

    pub fn undo(&mut self, max_chars: usize, lex_lang: Option<&str>) -> UndoRedoResult {
        let Some(mut entry) = self.undo_stack.pop() else {
            return self.empty_undo_redo();
        };
        let cursor = match &mut entry {
            UndoEntry::Edits(e) => {
                for op in &e.undo_ops {
                    self.replace_raw(op.pos, op.pos + op.remove_utf16, &op.insert);
                }
                e.before_cursor.min(self.total_utf16)
            }
            UndoEntry::Snapshot(snap) => {
                self.swap_snapshot(snap);
                snap.before_cursor.min(self.total_utf16)
            }
        };
        self.redo_stack.push(entry);
        self.dirty = self.clean_undo_depth != Some(self.undo_stack.len());
        let win = self.window(cursor, max_chars, true, None, lex_lang);
        UndoRedoResult {
            ok: true,
            cursor_utf16: cursor,
            window: Some(win),
            total_utf16: self.total_utf16,
            total_lines: self.total_lines,
            total_bytes: self.total_bytes,
            dirty: self.dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        }
    }

    pub fn redo(&mut self, max_chars: usize, lex_lang: Option<&str>) -> UndoRedoResult {
        let Some(mut entry) = self.redo_stack.pop() else {
            return self.empty_undo_redo();
        };
        let cursor = match &mut entry {
            UndoEntry::Edits(e) => {
                for op in &e.redo_ops {
                    self.replace_raw(op.pos, op.pos + op.remove_utf16, &op.insert);
                }
                e.after_cursor.min(self.total_utf16)
            }
            UndoEntry::Snapshot(snap) => {
                self.swap_snapshot(snap);
                snap.after_cursor.min(self.total_utf16)
            }
        };
        self.undo_stack.push(entry);
        self.dirty = self.clean_undo_depth != Some(self.undo_stack.len());
        let win = self.window(cursor, max_chars, true, None, lex_lang);
        UndoRedoResult {
            ok: true,
            cursor_utf16: cursor,
            window: Some(win),
            total_utf16: self.total_utf16,
            total_lines: self.total_lines,
            total_bytes: self.total_bytes,
            dirty: self.dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        }
    }

    /// Single-pass streaming format across all pieces with progress and cancel.
    /// Keeps at most one swap-pointer snapshot in undo history so Ctrl+Z undoes
    /// a 57 MB format in O(1) without doubling memory across repeated runs.
    pub fn format_doc<F>(
        &mut self,
        lang: &str,
        cursor_utf16: usize,
        max_chars: usize,
        cancelled: &AtomicBool,
        mut on_progress: F,
    ) -> Result<FormatResult, DiskError>
    where
        F: FnMut(u64, u64),
    {
        let Some(mut formatter) = bigfile_lang::StreamFormatter::new(lang) else {
            let win = self.window(cursor_utf16, max_chars, true, None, Some(lang));
            return Ok(FormatResult {
                changed: false,
                window: win,
                total_utf16: self.total_utf16,
                total_lines: self.total_lines,
                total_bytes: self.total_bytes,
                max_line_utf16: self.max_line_utf16,
                dirty: self.dirty,
                can_undo: !self.undo_stack.is_empty(),
                can_redo: !self.redo_stack.is_empty(),
            });
        };

        let total = self.total_bytes as u64;
        on_progress(0, total);
        let mut formatted = String::with_capacity(self.total_bytes + self.total_bytes / 6 + 64);
        let mut processed = 0u64;

        for &p in &self.pieces {
            if cancelled.load(Ordering::Relaxed) {
                return Err(DiskError::new("cancelled", "format cancelled"));
            }
            let s = self.piece_str(p);
            formatter.push(s, &mut formatted);
            processed += s.len() as u64;
            on_progress(processed.min(total), total);
        }
        formatter.finish(&mut formatted);

        if cancelled.load(Ordering::Relaxed) {
            return Err(DiskError::new("cancelled", "format cancelled"));
        }

        if self.equals_str(&formatted) {
            on_progress(total, total);
            let win = self.window(cursor_utf16, max_chars, true, None, Some(lang));
            return Ok(FormatResult {
                changed: false,
                window: win,
                total_utf16: self.total_utf16,
                total_lines: self.total_lines,
                total_bytes: self.total_bytes,
                max_line_utf16: self.max_line_utf16,
                dirty: self.dirty,
                can_undo: !self.undo_stack.is_empty(),
                can_redo: !self.redo_stack.is_empty(),
            });
        }

        let (new_pieces, new_utf16, new_lines, new_max_line) = build_pieces(&formatted);
        let new_bytes = formatted.len();
        let before_cursor = cursor_utf16.min(self.total_utf16);
        // Preserve approximate relative position through the format.
        let after_cursor = if self.total_utf16 > 0 {
            ((before_cursor as u128 * new_utf16 as u128) / self.total_utf16 as u128) as usize
        } else {
            0
        };

        // Keep at most one large buffer snapshot in memory at a time.
        self.redo_stack.clear();
        if self.undo_stack.iter().any(|e| matches!(e, UndoEntry::Snapshot(_))) {
            self.undo_stack.retain(|e| !matches!(e, UndoEntry::Snapshot(_)));
            self.clean_undo_depth = None;
        }
        if self.clean_undo_depth.is_some_and(|d| d > self.undo_stack.len()) {
            self.clean_undo_depth = None;
        }

        let prev_original = std::mem::replace(&mut self.original, formatted);
        let prev_add_buf = std::mem::take(&mut self.add_buf);
        let prev_pieces = std::mem::replace(&mut self.pieces, new_pieces);
        let prev_max_line = std::mem::replace(&mut self.max_line_utf16, new_max_line);

        self.total_bytes = new_bytes;
        self.total_utf16 = new_utf16;
        self.total_lines = new_lines;
        self.lex_states.clear();

        self.undo_stack.push(UndoEntry::Snapshot(DocSnapshot {
            alt_original: prev_original,
            alt_add_buf: prev_add_buf,
            alt_pieces: prev_pieces,
            alt_max_line_utf16: prev_max_line,
            before_cursor,
            after_cursor,
        }));
        self.dirty = self.clean_undo_depth != Some(self.undo_stack.len());

        on_progress(total, total);
        let next_cap = if self.total_lines <= 50 && self.max_line_utf16 > LONG_LINE_MARK {
            max_chars.min(48 * 1024)
        } else {
            max_chars
        };
        let win = self.window(after_cursor, next_cap, true, None, Some(lang));
        Ok(FormatResult {
            changed: true,
            window: win,
            total_utf16: self.total_utf16,
            total_lines: self.total_lines,
            total_bytes: self.total_bytes,
            max_line_utf16: self.max_line_utf16,
            dirty: self.dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        })
    }

    fn edit_result(&self) -> EditResult {
        EditResult {
            total_utf16: self.total_utf16,
            total_lines: self.total_lines,
            total_bytes: self.total_bytes,
            dirty: self.dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        }
    }

    fn empty_undo_redo(&self) -> UndoRedoResult {
        UndoRedoResult {
            ok: false,
            cursor_utf16: 0,
            window: None,
            total_utf16: self.total_utf16,
            total_lines: self.total_lines,
            total_bytes: self.total_bytes,
            dirty: self.dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        }
    }

    /// Single-pass O(N) literal matcher across all pieces, bridging matches that
    /// cross piece boundaries. Returns `false` if cancelled via `cancel_token`.
    fn for_each_match<F>(
        &self,
        query: &str,
        match_case: bool,
        cancel_token: Option<(&AtomicU64, u64)>,
        mut on_hit: F,
    ) -> bool
    where
        F: FnMut(usize, usize) -> bool,
    {
        if query.is_empty() {
            return true;
        }
        let needle_u16 = scan_stats(query).0;
        let ascii_ci = !match_case && query.is_ascii();
        let needle_bytes: Vec<u8> = if ascii_ci {
            query.as_bytes().iter().map(|b| b.to_ascii_lowercase()).collect()
        } else {
            query.as_bytes().to_vec()
        };
        let unicode_needle = if !match_case && !ascii_ci {
            Some(query.to_lowercase())
        } else {
            None
        };

        let overlap_bytes_target = if let Some(ref un) = unicode_needle {
            un.len().max(query.len()) * 4
        } else {
            needle_bytes.len().saturating_sub(1)
        };
        let mut tail_str = String::new();
        let mut tail_u16 = 0usize;
        let mut doc_u16 = 0usize;
        let mut last_hit_end = 0usize;

        for (piece_idx, &p) in self.pieces.iter().enumerate() {
            if let Some((atom, expected)) = cancel_token {
                if (piece_idx & 15) == 0 && atom.load(Ordering::Relaxed) != expected {
                    return false;
                }
            }

            let ps = self.piece_str(p);
            let combined_owned;
            let hay: &str;
            let hay_start_u16: usize;
            let hay_is_ascii: bool;

            if tail_str.is_empty() {
                hay = ps;
                hay_start_u16 = doc_u16;
                hay_is_ascii = ps.len() == p.utf16_len;
            } else {
                combined_owned = format!("{tail_str}{ps}");
                hay = &combined_owned;
                hay_start_u16 = doc_u16 - tail_u16;
                hay_is_ascii = tail_str.is_ascii() && ps.len() == p.utf16_len;
            }

            let mut stopped = false;
            if let Some(ref un) = unicode_needle {
                let hay_chars: Vec<(usize, char)> = hay.char_indices().collect();
                let mut u16_pos = Vec::with_capacity(hay_chars.len() + 1);
                let mut acc = 0usize;
                for &(_, ch) in &hay_chars {
                    u16_pos.push(acc);
                    acc += ch.len_utf16();
                }
                u16_pos.push(acc);

                let needle_chars: Vec<char> = un.chars().collect();
                let nlen = needle_chars.len();
                if hay_chars.len() >= nlen && nlen > 0 {
                    let lower_chars: Vec<char> = hay_chars
                        .iter()
                        .map(|&(_, c)| c.to_lowercase().next().unwrap_or(c))
                        .collect();
                    let first_c = needle_chars[0];
                    let mut i = 0usize;
                    while i + nlen <= lower_chars.len() {
                        if lower_chars[i] == first_c && lower_chars[i..i + nlen] == needle_chars[..]
                        {
                            let hf = hay_start_u16 + u16_pos[i];
                            let ht = hay_start_u16 + u16_pos[i + nlen];
                            if hf >= last_hit_end {
                                last_hit_end = ht;
                                if !on_hit(hf, ht) {
                                    stopped = true;
                                    break;
                                }
                                i += nlen;
                                continue;
                            }
                        }
                        i += 1;
                    }
                }
            } else {
                let hbytes = hay.as_bytes();
                let nlen = needle_bytes.len();
                if hbytes.len() >= nlen {
                    let first_b = needle_bytes[0];
                    let first_alt = if ascii_ci {
                        first_b.to_ascii_uppercase()
                    } else {
                        first_b
                    };
                    let mut i = 0usize;
                    let mut cur_byte = 0usize;
                    let mut cur_u16 = 0usize;
                    while i + nlen <= hbytes.len() {
                        let b = hbytes[i];
                        let matched = if !ascii_ci {
                            b == first_b && &hbytes[i..i + nlen] == needle_bytes.as_slice()
                        } else if b == first_b || b == first_alt {
                            hbytes[i..i + nlen]
                                .iter()
                                .zip(needle_bytes.iter())
                                .all(|(hb, nb)| hb.to_ascii_lowercase() == *nb)
                        } else {
                            false
                        };
                        if matched {
                            let hit_rel_u16 = if hay_is_ascii {
                                i
                            } else {
                                cur_u16 += scan_stats(&hay[cur_byte..i]).0;
                                cur_byte = i;
                                cur_u16
                            };
                            let hf = hay_start_u16 + hit_rel_u16;
                            let ht = hf + needle_u16;
                            if hf >= last_hit_end {
                                last_hit_end = ht;
                                if !on_hit(hf, ht) {
                                    stopped = true;
                                    break;
                                }
                                i += nlen;
                                continue;
                            }
                        }
                        i += 1;
                    }
                }
            }

            if stopped {
                break;
            }
            if overlap_bytes_target > 0 {
                let mut keep_from = hay.len().saturating_sub(overlap_bytes_target);
                while keep_from < hay.len() && !hay.is_char_boundary(keep_from) {
                    keep_from += 1;
                }
                let next_tail = hay[keep_from..].to_string();
                tail_u16 = scan_stats(&next_tail).0;
                tail_str = next_tail;
            } else {
                tail_str.clear();
                tail_u16 = 0;
            }
            doc_u16 += p.utf16_len;
        }
        true
    }

    /// Run full-document literal search directly across pieces in one pass.
    pub fn search(
        &self,
        query: &str,
        match_case: bool,
        from_utf16: usize,
        direction: i32,
        window_start: usize,
        window_end: usize,
        cancel_token: Option<(&AtomicU64, u64)>,
    ) -> SearchResult {
        if query.is_empty() {
            return SearchResult {
                query: String::new(),
                total_matches: 0,
                capped: false,
                active_index: None,
                active_match: None,
                window_matches: Vec::new(),
                cancelled: false,
            };
        }

        let mut total_matches = 0usize;
        let mut capped = false;
        let mut window_matches: Vec<MatchRange> = Vec::new();
        let mut first_match: Option<(usize, MatchRange)> = None;
        let mut last_match: Option<(usize, MatchRange)> = None;
        let mut next_match: Option<(usize, MatchRange)> = None;
        let mut prev_match: Option<(usize, MatchRange)> = None;

        let completed = self.for_each_match(query, match_case, cancel_token, |hit_from, hit_to| {
            if hit_to > window_start
                && hit_from < window_end
                && window_matches.len() < MAX_WINDOW_HIGHLIGHTS
            {
                window_matches.push(MatchRange {
                    from: hit_from,
                    to: hit_to,
                });
            }
            if total_matches < MAX_SEARCH_COUNT {
                let idx = total_matches;
                let range = MatchRange {
                    from: hit_from,
                    to: hit_to,
                };
                if first_match.is_none() {
                    first_match = Some((idx, range.clone()));
                }
                last_match = Some((idx, range.clone()));
                if direction >= 0 && next_match.is_none() && hit_from >= from_utf16 {
                    next_match = Some((idx, range.clone()));
                }
                if direction < 0 && hit_from < from_utf16 {
                    prev_match = Some((idx, range));
                }
                total_matches += 1;
            } else {
                capped = true;
                if direction >= 0 && next_match.is_none() && hit_from >= from_utf16 {
                    next_match = Some((
                        total_matches,
                        MatchRange {
                            from: hit_from,
                            to: hit_to,
                        },
                    ));
                }
                if direction < 0 && hit_from < from_utf16 {
                    prev_match = Some((
                        total_matches,
                        MatchRange {
                            from: hit_from,
                            to: hit_to,
                        },
                    ));
                }
            }
            true
        });

        if !completed {
            return SearchResult {
                query: query.to_string(),
                total_matches: 0,
                capped: false,
                active_index: None,
                active_match: None,
                window_matches: Vec::new(),
                cancelled: true,
            };
        }

        let picked = if direction < 0 {
            prev_match.or(last_match)
        } else {
            next_match.or(first_match)
        };
        let (active_index, active_match) = match picked {
            Some((idx, m)) => (Some(idx), Some(m)),
            None => (None, None),
        };

        SearchResult {
            query: query.to_string(),
            total_matches,
            capped,
            active_index,
            active_match,
            window_matches,
            cancelled: false,
        }
    }

    /// Replace every occurrence of `query` with `replacement` in one pass and one undo step.
    pub fn replace_all(
        &mut self,
        query: &str,
        replacement: &str,
        match_case: bool,
        center_utf16: usize,
        max_chars: usize,
        lex_lang: Option<&str>,
    ) -> ReplaceAllResult {
        if query.is_empty() {
            let win = self.window(center_utf16, max_chars, true, None, lex_lang);
            return ReplaceAllResult {
                replaced: 0,
                window: win,
                total_utf16: self.total_utf16,
                total_lines: self.total_lines,
                total_bytes: self.total_bytes,
                dirty: self.dirty,
                can_undo: !self.undo_stack.is_empty(),
                can_redo: !self.redo_stack.is_empty(),
            };
        }

        let rep = normalize_eols(replacement);
        let mut hits: Vec<TextEdit> = Vec::new();
        self.for_each_match(query, match_case, None, |from, to| {
            hits.push(TextEdit {
                from,
                to,
                insert: rep.clone(),
            });
            hits.len() < 100_000
        });
        let replaced = hits.len();
        if replaced > 0 {
            self.apply_edits(&hits);
        }
        let win = self.window(center_utf16.min(self.total_utf16), max_chars, true, None, lex_lang);
        ReplaceAllResult {
            replaced,
            window: win,
            total_utf16: self.total_utf16,
            total_lines: self.total_lines,
            total_bytes: self.total_bytes,
            dirty: self.dirty,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
        }
    }

    /// Stream every piece to a temp file beside `target`, sync, preserve Unix
    /// permissions, and atomically rename into place. Never builds a 55 MB
    /// intermediate flat string.
    pub fn save_atomic(
        &mut self,
        target: &Path,
        expected_mtime: Option<f64>,
    ) -> Result<SaveResult, DiskError> {
        let target = match fs::symlink_metadata(target) {
            Ok(meta) if meta.file_type().is_symlink() => {
                fs::canonicalize(target).map_err(|err| DiskError::io(err, target))?
            }
            _ => target.to_path_buf(),
        };

        if let Some(expected) = expected_mtime {
            let meta = fs::metadata(&target).map_err(|err| DiskError::io(err, &target))?;
            let actual = meta.modified().map(disk::ms_of).unwrap_or(0.0);
            if actual != expected {
                return Err(DiskError::new(
                    "conflict",
                    format!("{} changed on disk before write", target.display()),
                ));
            }
        }

        let (dir, name) = disk::split_parent(&target).map_err(|err| DiskError::io(err, &target))?;
        let temp = dir.join(format!(
            ".{}.tmp-{}-bf{}",
            name.to_string_lossy(),
            std::process::id(),
            SESSION_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));

        let write_result = self.write_temp_and_rename(&temp, &target, expected_mtime);
        if write_result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        let res = write_result?;
        self.dirty = false;
        self.clean_undo_depth = Some(self.undo_stack.len());
        Ok(res)
    }

    fn write_temp_and_rename(
        &self,
        temp: &Path,
        target: &Path,
        expected_mtime: Option<f64>,
    ) -> Result<SaveResult, DiskError> {
        let file = fs::File::create(temp).map_err(|err| DiskError::io(err, temp))?;
        let mut writer = BufWriter::with_capacity(256 * 1024, file);
        let mut written_bytes = 0usize;

        for &p in &self.pieces {
            let s = self.piece_str(p);
            if !self.crlf || p.newlines == 0 {
                writer
                    .write_all(s.as_bytes())
                    .map_err(|err| DiskError::io(err, temp))?;
                written_bytes += s.len();
            } else {
                let bytes = s.as_bytes();
                let mut start = 0usize;
                for (i, &b) in bytes.iter().enumerate() {
                    if b == b'\n' {
                        if i > start {
                            writer
                                .write_all(&bytes[start..i])
                                .map_err(|err| DiskError::io(err, temp))?;
                            written_bytes += i - start;
                        }
                        writer
                            .write_all(b"\r\n")
                            .map_err(|err| DiskError::io(err, temp))?;
                        written_bytes += 2;
                        start = i + 1;
                    }
                }
                if start < bytes.len() {
                    writer
                        .write_all(&bytes[start..])
                        .map_err(|err| DiskError::io(err, temp))?;
                    written_bytes += bytes.len() - start;
                }
            }
        }
        writer.flush().map_err(|err| DiskError::io(err, temp))?;
        let inner = writer
            .into_inner()
            .map_err(|err| DiskError::io(err.into_error(), temp))?;
        inner.sync_all().map_err(|err| DiskError::io(err, temp))?;
        drop(inner);

        #[cfg(unix)]
        {
            if let Ok(meta) = std::fs::metadata(target) {
                if let Some(expected) = expected_mtime {
                    if meta.modified().map(disk::ms_of).unwrap_or(0.0) != expected {
                        return Err(DiskError::new(
                            "conflict",
                            format!("{} changed on disk before rename", target.display()),
                        ));
                    }
                }
                let _ = fs::set_permissions(temp, meta.permissions());
            }
        }
        #[cfg(not(unix))]
        if let Some(expected) = expected_mtime {
            let meta = fs::metadata(target).map_err(|err| DiskError::io(err, target))?;
            if meta.modified().map(disk::ms_of).unwrap_or(0.0) != expected {
                return Err(DiskError::new(
                    "conflict",
                    format!("{} changed on disk before rename", target.display()),
                ));
            }
        }

        fs::rename(temp, target).map_err(|err| DiskError::io(err, target))?;
        let meta = fs::metadata(target).map_err(|err| DiskError::io(err, target))?;
        Ok(SaveResult {
            mtime: meta.modified().map(disk::ms_of).unwrap_or(0.0),
            total_bytes: written_bytes,
        })
    }
}

// ---------------------------------------------------------------------------
// Managed session table
// ---------------------------------------------------------------------------

struct SessionEntry {
    window_label: String,
    root_id: String,
    rel_path: String,
    doc: Arc<Mutex<PieceDoc>>,
    search_gen: Arc<AtomicU64>,
}

/// Managed Tauri state holding open large-file sessions and in-flight load
/// cancellation flags.
#[derive(Default)]
pub struct BigFiles {
    sessions: Mutex<HashMap<String, SessionEntry>>,
    cancels: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl BigFiles {
    pub fn new() -> Self {
        Self::default()
    }

    fn get_session(
        &self,
        window_label: &str,
        session_id: &str,
    ) -> Result<(Arc<Mutex<PieceDoc>>, Arc<AtomicU64>, String, String), DiskError> {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard
            .get(session_id)
            .ok_or_else(|| DiskError::new("notFound", format!("no large-file session {session_id}")))?;
        if entry.window_label != window_label {
            return Err(DiskError::new(
                "permission",
                "session belongs to another window",
            ));
        }
        Ok((
            Arc::clone(&entry.doc),
            Arc::clone(&entry.search_gen),
            entry.root_id.clone(),
            entry.rel_path.clone(),
        ))
    }

    /// Drop every session owned by `window_label` when that window closes.
    pub(crate) fn close_window(&self, window_label: &str) {
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|_, entry| entry.window_label != window_label);
    }
}

async fn blocking<T, F>(work: F) -> Result<T, DiskError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, DiskError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| DiskError::new("io", err.to_string()))?
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

/// Stream a disk file into a Rust piece table on a background pool thread,
/// emitting throttled `bigfile.progress` events to the requesting window.
#[tauri::command]
pub async fn bigfile_open<R: Runtime>(
    window: WebviewWindow<R>,
    app: AppHandle<R>,
    root: String,
    path: String,
    open_id: String,
    window_chars: Option<usize>,
) -> Result<OpenResult, DiskError> {
    disk::guard(&window)?;
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let bf = app.state::<BigFiles>();
        let mut map = bf.cancels.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(open_id.clone(), Arc::clone(&cancel));
    }

    let win_label = window.label().to_string();
    let app_clone = app.clone();
    let win_clone = window.clone();
    let open_id_clone = open_id.clone();
    let root_clone = root.clone();
    let path_clone = path.clone();
    let max_chars = window_chars.unwrap_or(64 * 1024);

    let res = blocking(move || {
        let target: PathBuf = app_clone
            .state::<Disk>()
            .resolve_path(&root_clone, &path_clone, true)?;

        let mut last_emit = Instant::now() - PROGRESS_INTERVAL;
        let (mut doc, mtime) = PieceDoc::load_from_path(&target, &cancel, |loaded, total| {
            let now = Instant::now();
            if loaded == 0 || loaded >= total || now.duration_since(last_emit) >= PROGRESS_INTERVAL
            {
                last_emit = now;
                let payload = serde_json::json!({
                    "openId": open_id_clone,
                    "loadedBytes": loaded,
                    "totalBytes": total,
                });
                crate::send_window_command(&win_clone, "bigfile.progress", Some(&payload));
            }
        })?;

        let first_line_preview = doc.first_line_preview();
        let initial_cap = if doc.max_line_utf16 > LONG_LINE_MARK {
            max_chars.min(48 * 1024)
        } else {
            max_chars
        };
        let window_slice = doc.window(0, initial_cap, true, None, None);
        let total_bytes = doc.total_bytes;
        let total_utf16 = doc.total_utf16;
        let total_lines = doc.total_lines;
        let max_line_utf16 = doc.max_line_utf16;
        let crlf = doc.crlf;

        let session_id = uuid::Uuid::new_v4().simple().to_string();
        let bf = app_clone.state::<BigFiles>();
        let mut sessions = bf.sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions.insert(
            session_id.clone(),
            SessionEntry {
                window_label: win_label,
                root_id: root_clone,
                rel_path: path_clone,
                doc: Arc::new(Mutex::new(doc)),
                search_gen: Arc::new(AtomicU64::new(0)),
            },
        );

        Ok(OpenResult {
            session_id,
            total_bytes,
            total_utf16,
            total_lines,
            max_line_utf16,
            mtime,
            crlf,
            first_line_preview,
            window: window_slice,
        })
    })
    .await;

    {
        let bf = app.state::<BigFiles>();
        let mut map = bf.cancels.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(&open_id);
    }

    res
}

#[tauri::command]
pub async fn bigfile_cancel<R: Runtime>(
    window: WebviewWindow<R>,
    bigfiles: State<'_, BigFiles>,
    open_id: String,
) -> Result<bool, DiskError> {
    disk::guard(&window)?;
    let map = bigfiles.cancels.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(flag) = map.get(&open_id) {
        flag.store(true, Ordering::Relaxed);
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub async fn bigfile_window<R: Runtime>(
    window: WebviewWindow<R>,
    bigfiles: State<'_, BigFiles>,
    session_id: String,
    center_utf16: usize,
    max_chars: Option<usize>,
    snap_line: Option<bool>,
    target_line: Option<usize>,
    lex_lang: Option<String>,
) -> Result<WindowSlice, DiskError> {
    disk::guard(&window)?;
    let (doc, _, _, _) = bigfiles.get_session(window.label(), &session_id)?;
    let cap = max_chars.unwrap_or(64 * 1024);
    let snap = snap_line.unwrap_or(true);
    blocking(move || {
        let mut guard = doc.lock().unwrap_or_else(|e| e.into_inner());
        Ok(guard.window(center_utf16, cap, snap, target_line, lex_lang.as_deref()))
    })
    .await
}

#[tauri::command]
pub async fn bigfile_edit<R: Runtime>(
    window: WebviewWindow<R>,
    bigfiles: State<'_, BigFiles>,
    session_id: String,
    edits: Vec<TextEdit>,
) -> Result<EditResult, DiskError> {
    disk::guard(&window)?;
    let (doc, _, _, _) = bigfiles.get_session(window.label(), &session_id)?;
    blocking(move || {
        let mut guard = doc.lock().unwrap_or_else(|e| e.into_inner());
        Ok(guard.apply_edits(&edits))
    })
    .await
}

#[tauri::command]
pub async fn bigfile_undo<R: Runtime>(
    window: WebviewWindow<R>,
    bigfiles: State<'_, BigFiles>,
    session_id: String,
    max_chars: Option<usize>,
    lex_lang: Option<String>,
) -> Result<UndoRedoResult, DiskError> {
    disk::guard(&window)?;
    let (doc, _, _, _) = bigfiles.get_session(window.label(), &session_id)?;
    let cap = max_chars.unwrap_or(64 * 1024);
    blocking(move || {
        let mut guard = doc.lock().unwrap_or_else(|e| e.into_inner());
        Ok(guard.undo(cap, lex_lang.as_deref()))
    })
    .await
}

#[tauri::command]
pub async fn bigfile_redo<R: Runtime>(
    window: WebviewWindow<R>,
    bigfiles: State<'_, BigFiles>,
    session_id: String,
    max_chars: Option<usize>,
    lex_lang: Option<String>,
) -> Result<UndoRedoResult, DiskError> {
    disk::guard(&window)?;
    let (doc, _, _, _) = bigfiles.get_session(window.label(), &session_id)?;
    let cap = max_chars.unwrap_or(64 * 1024);
    blocking(move || {
        let mut guard = doc.lock().unwrap_or_else(|e| e.into_inner());
        Ok(guard.redo(cap, lex_lang.as_deref()))
    })
    .await
}

#[tauri::command]
pub async fn bigfile_search<R: Runtime>(
    window: WebviewWindow<R>,
    bigfiles: State<'_, BigFiles>,
    session_id: String,
    query: String,
    match_case: bool,
    from_utf16: usize,
    direction: i32,
    window_start: usize,
    window_end: usize,
) -> Result<SearchResult, DiskError> {
    disk::guard(&window)?;
    let (doc, search_gen, _, _) = bigfiles.get_session(window.label(), &session_id)?;
    let my_gen = search_gen.fetch_add(1, Ordering::Relaxed) + 1;
    blocking(move || {
        let guard = doc.lock().unwrap_or_else(|e| e.into_inner());
        Ok(guard.search(
            &query,
            match_case,
            from_utf16,
            direction,
            window_start,
            window_end,
            Some((&search_gen, my_gen)),
        ))
    })
    .await
}

#[tauri::command]
pub async fn bigfile_replace_all<R: Runtime>(
    window: WebviewWindow<R>,
    bigfiles: State<'_, BigFiles>,
    session_id: String,
    query: String,
    replacement: String,
    match_case: bool,
    center_utf16: usize,
    max_chars: Option<usize>,
    lex_lang: Option<String>,
) -> Result<ReplaceAllResult, DiskError> {
    disk::guard(&window)?;
    let (doc, _, _, _) = bigfiles.get_session(window.label(), &session_id)?;
    let cap = max_chars.unwrap_or(64 * 1024);
    blocking(move || {
        let mut guard = doc.lock().unwrap_or_else(|e| e.into_inner());
        Ok(guard.replace_all(
            &query,
            &replacement,
            match_case,
            center_utf16,
            cap,
            lex_lang.as_deref(),
        ))
    })
    .await
}

/// Stream-format an open large-file session on a background thread with
/// progress notifications (`bigfile.progress`) and cancellation via `bigfile_cancel`.
#[tauri::command]
pub async fn bigfile_format<R: Runtime>(
    window: WebviewWindow<R>,
    app: AppHandle<R>,
    bigfiles: State<'_, BigFiles>,
    session_id: String,
    lang: String,
    format_id: String,
    cursor_utf16: Option<usize>,
    max_chars: Option<usize>,
) -> Result<FormatResult, DiskError> {
    disk::guard(&window)?;
    let (doc, _, _, _) = bigfiles.get_session(window.label(), &session_id)?;
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut map = bigfiles.cancels.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(format_id.clone(), Arc::clone(&cancel));
    }

    let win_clone = window.clone();
    let format_id_clone = format_id.clone();
    let cursor = cursor_utf16.unwrap_or(0);
    let cap = max_chars.unwrap_or(96 * 1024);

    let res = blocking(move || {
        let mut guard = doc.lock().unwrap_or_else(|e| e.into_inner());
        let mut last_emit = Instant::now() - PROGRESS_INTERVAL;
        guard.format_doc(&lang, cursor, cap, &cancel, |done, total| {
            let now = Instant::now();
            if done == 0 || done >= total || now.duration_since(last_emit) >= PROGRESS_INTERVAL {
                last_emit = now;
                let payload = serde_json::json!({
                    "openId": format_id_clone,
                    "loadedBytes": done,
                    "totalBytes": total,
                });
                crate::send_window_command(&win_clone, "bigfile.progress", Some(&payload));
            }
        })
    })
    .await;

    {
        let bf = app.state::<BigFiles>();
        let mut map = bf.cancels.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(&format_id);
    }

    res
}

#[tauri::command]
pub async fn bigfile_save<R: Runtime>(
    window: WebviewWindow<R>,
    app: AppHandle<R>,
    bigfiles: State<'_, BigFiles>,
    session_id: String,
    expected_mtime: Option<f64>,
) -> Result<SaveResult, DiskError> {
    disk::guard(&window)?;
    let (doc, _, root_id, rel_path) = bigfiles.get_session(window.label(), &session_id)?;
    blocking(move || {
        let target = app.state::<Disk>().resolve_path(&root_id, &rel_path, false)?;
        let mut guard = doc.lock().unwrap_or_else(|e| e.into_inner());
        guard.save_atomic(&target, expected_mtime)
    })
    .await
}

#[tauri::command]
pub async fn bigfile_close<R: Runtime>(
    window: WebviewWindow<R>,
    bigfiles: State<'_, BigFiles>,
    session_id: String,
) -> Result<bool, DiskError> {
    disk::guard(&window)?;
    let mut guard = bigfiles.sessions.lock().unwrap_or_else(|e| e.into_inner());
    let owns = guard
        .get(&session_id)
        .is_some_and(|e| e.window_label == window.label());
    if owns {
        guard.remove(&session_id);
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub async fn bigfile_read_range<R: Runtime>(
    window: WebviewWindow<R>,
    bigfiles: State<'_, BigFiles>,
    session_id: String,
    from_utf16: usize,
    to_utf16: usize,
) -> Result<String, DiskError> {
    disk::guard(&window)?;
    let (doc, _, _, _) = bigfiles.get_session(window.label(), &session_id)?;
    blocking(move || {
        let guard = doc.lock().unwrap_or_else(|e| e.into_inner());
        let capped_to = to_utf16.min(from_utf16.saturating_add(MAX_READ_RANGE));
        Ok(guard.slice_utf16(from_utf16, capped_to))
    })
    .await
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_and_line_col_mixed_unicode() {
        // "Ahoj 😀\nčeský řádek\nend"
        // UTF-16 lengths: "Ahoj " (5) + "😀" (2) + "\n" (1) = 8
        // Line 2 starts at UTF-16 offset 8: "český řádek\n" (12) -> line 3 starts at 20.
        let doc = PieceDoc::from_normalized("Ahoj 😀\nčeský řádek\nend".to_string(), false);
        assert_eq!(doc.total_lines, 3);
        assert_eq!(doc.total_utf16, 23);
        assert_eq!(doc.line_col_at_utf16(0), (1, 1));
        assert_eq!(doc.line_col_at_utf16(5), (1, 6));
        assert_eq!(doc.line_col_at_utf16(7), (1, 8));
        assert_eq!(doc.line_col_at_utf16(8), (2, 1));
        assert_eq!(doc.line_col_at_utf16(14), (2, 7));
        assert_eq!(doc.line_col_at_utf16(20), (3, 1));
        assert_eq!(doc.utf16_at_line(1), 0);
        assert_eq!(doc.utf16_at_line(2), 8);
        assert_eq!(doc.utf16_at_line(3), 20);
    }

    #[test]
    fn edit_undo_redo_and_piece_boundary_search() {
        let prefix = "a".repeat(INITIAL_PIECE_BYTES - 3);
        let text = format!("{prefix}FINDME_BOUNDARY{}", "z".repeat(1000));
        let mut doc = PieceDoc::from_normalized(text, false);
        assert!(doc.pieces.len() >= 2);

        // Search across the 64 KiB piece boundary.
        let hit = doc.search("findme_boundary", false, 0, 1, 0, doc.total_utf16, None);
        assert_eq!(hit.total_matches, 1);
        let m = hit.active_match.expect("boundary match");
        assert_eq!(m.from, INITIAL_PIECE_BYTES - 3);
        assert_eq!(m.to, INITIAL_PIECE_BYTES - 3 + 15);
        assert_eq!(doc.slice_utf16(m.from, m.to), "FINDME_BOUNDARY");

        // Edit across boundary, undo, redo.
        doc.apply_edits(&[TextEdit {
            from: m.from,
            to: m.to,
            insert: "REPLACED😀".to_string(),
        }]);
        assert!(doc.dirty);
        assert_eq!(doc.slice_utf16(m.from, m.from + 10), "REPLACED😀");

        let u = doc.undo(4096, None);
        assert!(u.ok);
        assert!(!doc.dirty);
        assert_eq!(doc.slice_utf16(m.from, m.to), "FINDME_BOUNDARY");

        let r = doc.redo(4096, None);
        assert!(r.ok);
        assert!(doc.dirty);
        assert_eq!(doc.slice_utf16(m.from, m.from + 10), "REPLACED😀");
    }

    #[test]
    fn streaming_load_handles_split_utf8_and_crlf_and_saves_atomic() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("split.txt");
        // Place a 4-byte emoji and a CRLF right across the 1 MiB read chunk boundary.
        let mut raw = vec![b'x'; READ_CHUNK_BYTES - 2];
        raw.extend_from_slice("😀\r\nčau\r\n".as_bytes());
        raw.extend_from_slice(&vec![b'y'; 500]);
        fs::write(&file_path, &raw).unwrap();

        let cancel = AtomicBool::new(false);
        let mut progress_calls = 0usize;
        let (mut doc, mtime) =
            PieceDoc::load_from_path(&file_path, &cancel, |_, _| progress_calls += 1).unwrap();
        assert!(progress_calls >= 2);
        assert!(doc.crlf);
        assert_eq!(doc.total_lines, 3);
        let around = doc.slice_utf16(READ_CHUNK_BYTES - 4, READ_CHUNK_BYTES + 12);
        // 16 UTF-16 units: "xx"(2) + "😀"(2) + "\n"(1) + "čau"(3) + "\n"(1) + "yyyyyyy"(7).
        assert_eq!(around, "xx😀\nčau\nyyyyyyy");

        // Save back and verify CRLF + emoji survived byte-for-byte.
        doc.apply_edits(&[TextEdit {
            from: 0,
            to: 1,
            insert: "Z".to_string(),
        }]);
        let saved = doc.save_atomic(&file_path, Some(mtime)).unwrap();
        assert!(!doc.dirty);
        let reloaded = fs::read(&file_path).unwrap();
        assert_eq!(reloaded[0], b'Z');
        assert_eq!(reloaded.len(), raw.len());
        assert_eq!(saved.total_bytes, raw.len());
        assert_eq!(&reloaded[1..], &raw[1..]);

        // Stale expected_mtime must return conflict.
        let err = doc.save_atomic(&file_path, Some(mtime - 1000.0)).unwrap_err();
        assert_eq!(err.code(), "conflict");
    }

    #[test]
    fn huge_single_line_conversations_fixture_if_present() {
        let p = Path::new("../ignore/conversations.json");
        if !p.exists() {
            return;
        }
        let t0 = Instant::now();
        let cancel = AtomicBool::new(false);
        let mut progress_events = 0usize;
        let (mut doc, _mtime) =
            PieceDoc::load_from_path(p, &cancel, |_, _| progress_events += 1).unwrap();
        let load_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let t1 = Instant::now();
        let win_mid = doc.window(doc.total_utf16 / 2, 32 * 1024, true, None, None);
        let win_ms = t1.elapsed().as_secs_f64() * 1000.0;

        let t2 = Instant::now();
        doc.apply_edits(&[TextEdit {
            from: win_mid.window_start + 10,
            to: win_mid.window_start + 10,
            insert: "EDIT".to_string(),
        }]);
        let edit_ms = t2.elapsed().as_secs_f64() * 1000.0;

        let t3 = Instant::now();
        let search = doc.search("Foundation", true, 0, 1, 0, 32 * 1024, None);
        let search_ms = t3.elapsed().as_secs_f64() * 1000.0;

        assert!(progress_events >= 10);
        assert!(win_mid.is_long_line);
        assert_eq!(win_mid.start_line, 1);
        assert_eq!(win_mid.start_col, win_mid.window_start + 1);
        assert!(search.total_matches > 0);
        eprintln!(
            "[bigfile bench conversations.json] load={load_ms:.1}ms win={win_ms:.3}ms edit={edit_ms:.3}ms search={search_ms:.1}ms matches={}",
            search.total_matches
        );
    }
}
