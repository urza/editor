//! Lexical state scanner and streaming code formatters for the native Rust
//! large-file engine (`bigfile.rs`).
//!
//! Mirrors `app/js/editor/lexstate.js` and `app/js/editor/formatters.js`
//! byte-for-byte so desktop native sessions and browser/phone Worker sessions
//! produce identical indentation, line breaks, and mid-file highlight states.

pub const LEX_NORMAL: u8 = 0;
pub const LEX_DQ_STRING: u8 = 1;
pub const LEX_SQ_STRING: u8 = 2;
pub const LEX_TEMPLATE: u8 = 3;
pub const LEX_BLOCK_COMMENT: u8 = 4;
pub const LEX_LINE_COMMENT: u8 = 5;
pub const LEX_CS_VERBATIM: u8 = 6;
pub const LEX_HTML_COMMENT: u8 = 7;
pub const LEX_HTML_COMMENT_D1: u8 = 8;
pub const LEX_HTML_COMMENT_D2: u8 = 9;
pub const LEX_HTML_TAG: u8 = 10;
pub const LEX_HTML_ATTR_DQ: u8 = 11;
pub const LEX_HTML_ATTR_SQ: u8 = 12;
pub const LEX_SLASH: u8 = 15;
pub const LEX_HTML_LT: u8 = 16;
pub const LEX_HTML_LT_BANG: u8 = 17;
pub const LEX_HTML_LT_BD: u8 = 18;
pub const LEX_CS_AT: u8 = 19;

pub const LEX_MD_BOL: u8 = 0;
pub const LEX_MD_MID: u8 = 20;
pub const LEX_MD_FENCE_BT_BOL: u8 = 21;
pub const LEX_MD_FENCE_BT_MID: u8 = 22;
pub const LEX_MD_FENCE_TL_BOL: u8 = 23;
pub const LEX_MD_FENCE_TL_MID: u8 = 24;

pub const LEX_ESCAPED: u8 = 0x80;

const MAX_INDENT_DEPTH: usize = 256;

/// Collapse vrtti language ids into the lexical family scanned per 64 KiB piece.
pub fn normalize_lex_lang(lang: &str) -> &'static str {
    match lang {
        "json" => "json",
        "javascript" | "jsx" | "typescript" | "tsx" | "js" => "js",
        "css" => "css",
        "html" => "html",
        "csharp" => "csharp",
        "markdown" => "markdown",
        _ => "",
    }
}

/// Advance the 1-byte lexical state across UTF-8 bytes of `text`.
/// All state delimiters are pure ASCII (< 0x80), so scanning UTF-8 bytes matches
/// JS UTF-16 scanning at every character boundary.
pub fn advance_lex_state(lang: &str, state: u8, text: &str) -> u8 {
    let family = normalize_lex_lang(lang);
    if family.is_empty() || text.is_empty() {
        return state;
    }
    let bytes = text.as_bytes();
    match family {
        "json" => advance_json(state, bytes),
        "js" => advance_js(state, bytes),
        "css" => advance_css(state, bytes),
        "csharp" => advance_csharp(state, bytes),
        "html" => advance_html(state, bytes),
        "markdown" => advance_markdown(state, bytes),
        _ => LEX_NORMAL,
    }
}

fn advance_block_comment(mut state: u8, bytes: &[u8], mut i: usize) -> (u8, usize) {
    let len = bytes.len();
    if (state & LEX_ESCAPED) != 0 && i < len {
        let b = bytes[i];
        if b == b'/' {
            return (LEX_NORMAL, i + 1);
        }
        if b == b'*' {
            return (LEX_BLOCK_COMMENT | LEX_ESCAPED, i + 1);
        }
        state = LEX_BLOCK_COMMENT;
        i += 1;
    }
    while i < len {
        if bytes[i] == b'*' {
            if i + 1 >= len {
                return (LEX_BLOCK_COMMENT | LEX_ESCAPED, len);
            }
            if bytes[i + 1] == b'/' {
                return (LEX_NORMAL, i + 2);
            }
        }
        i += 1;
    }
    (state, len)
}

fn advance_json(mut state: u8, bytes: &[u8]) -> u8 {
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        let mode = state & 0x7f;
        match mode {
            LEX_NORMAL => {
                while i < len {
                    let b = bytes[i];
                    if b == b'"' {
                        state = LEX_DQ_STRING;
                        i += 1;
                        break;
                    }
                    if b == b'/' {
                        state = LEX_SLASH;
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            LEX_DQ_STRING => {
                if (state & LEX_ESCAPED) != 0 {
                    state = if bytes[i] == b'\n' {
                        LEX_NORMAL
                    } else {
                        LEX_DQ_STRING
                    };
                    i += 1;
                    continue;
                }
                while i < len {
                    let b = bytes[i];
                    if b == b'\\' {
                        if i + 1 < len {
                            if bytes[i + 1] == b'\n' {
                                state = LEX_NORMAL;
                                i += 2;
                                break;
                            }
                            i += 2;
                            continue;
                        }
                        state = LEX_DQ_STRING | LEX_ESCAPED;
                        i += 1;
                        break;
                    }
                    if b == b'"' || b == b'\n' {
                        state = LEX_NORMAL;
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            LEX_SLASH => {
                let b = bytes[i];
                if b == b'/' {
                    state = LEX_LINE_COMMENT;
                    i += 1;
                } else if b == b'*' {
                    state = LEX_BLOCK_COMMENT;
                    i += 1;
                } else {
                    state = LEX_NORMAL;
                }
            }
            LEX_LINE_COMMENT => {
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
                if i < len {
                    state = LEX_NORMAL;
                    i += 1;
                }
            }
            LEX_BLOCK_COMMENT => {
                let (next_state, next_i) = advance_block_comment(state, bytes, i);
                state = next_state;
                i = next_i;
            }
            _ => state = LEX_NORMAL,
        }
    }
    state
}

fn advance_js(mut state: u8, bytes: &[u8]) -> u8 {
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        let mode = state & 0x7f;
        match mode {
            LEX_NORMAL => {
                while i < len {
                    match bytes[i] {
                        b'"' => {
                            state = LEX_DQ_STRING;
                            i += 1;
                            break;
                        }
                        b'\'' => {
                            state = LEX_SQ_STRING;
                            i += 1;
                            break;
                        }
                        b'`' => {
                            state = LEX_TEMPLATE;
                            i += 1;
                            break;
                        }
                        b'/' => {
                            state = LEX_SLASH;
                            i += 1;
                            break;
                        }
                        _ => i += 1,
                    }
                }
            }
            LEX_DQ_STRING | LEX_SQ_STRING => {
                let quote = if mode == LEX_DQ_STRING { b'"' } else { b'\'' };
                if (state & LEX_ESCAPED) != 0 {
                    state = mode;
                    i += 1;
                    continue;
                }
                while i < len {
                    let b = bytes[i];
                    if b == b'\\' {
                        if i + 1 < len {
                            i += 2;
                            continue;
                        }
                        state = mode | LEX_ESCAPED;
                        i += 1;
                        break;
                    }
                    if b == quote || b == b'\n' {
                        state = LEX_NORMAL;
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            LEX_TEMPLATE => {
                if (state & LEX_ESCAPED) != 0 {
                    state = LEX_TEMPLATE;
                    i += 1;
                    continue;
                }
                while i < len {
                    let b = bytes[i];
                    if b == b'\\' {
                        if i + 1 < len {
                            i += 2;
                            continue;
                        }
                        state = LEX_TEMPLATE | LEX_ESCAPED;
                        i += 1;
                        break;
                    }
                    if b == b'`' {
                        state = LEX_NORMAL;
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            LEX_SLASH => {
                let b = bytes[i];
                if b == b'/' {
                    state = LEX_LINE_COMMENT;
                    i += 1;
                } else if b == b'*' {
                    state = LEX_BLOCK_COMMENT;
                    i += 1;
                } else {
                    state = LEX_NORMAL;
                }
            }
            LEX_LINE_COMMENT => {
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
                if i < len {
                    state = LEX_NORMAL;
                    i += 1;
                }
            }
            LEX_BLOCK_COMMENT => {
                let (next_state, next_i) = advance_block_comment(state, bytes, i);
                state = next_state;
                i = next_i;
            }
            _ => state = LEX_NORMAL,
        }
    }
    state
}

fn advance_css(mut state: u8, bytes: &[u8]) -> u8 {
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        let mode = state & 0x7f;
        match mode {
            LEX_NORMAL => {
                while i < len {
                    match bytes[i] {
                        b'"' => {
                            state = LEX_DQ_STRING;
                            i += 1;
                            break;
                        }
                        b'\'' => {
                            state = LEX_SQ_STRING;
                            i += 1;
                            break;
                        }
                        b'/' => {
                            state = LEX_SLASH;
                            i += 1;
                            break;
                        }
                        _ => i += 1,
                    }
                }
            }
            LEX_DQ_STRING | LEX_SQ_STRING => {
                let quote = if mode == LEX_DQ_STRING { b'"' } else { b'\'' };
                if (state & LEX_ESCAPED) != 0 {
                    state = mode;
                    i += 1;
                    continue;
                }
                while i < len {
                    let b = bytes[i];
                    if b == b'\\' {
                        if i + 1 < len {
                            i += 2;
                            continue;
                        }
                        state = mode | LEX_ESCAPED;
                        i += 1;
                        break;
                    }
                    if b == quote || b == b'\n' {
                        state = LEX_NORMAL;
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            LEX_SLASH => {
                if bytes[i] == b'*' {
                    state = LEX_BLOCK_COMMENT;
                    i += 1;
                } else {
                    state = LEX_NORMAL;
                }
            }
            LEX_BLOCK_COMMENT => {
                let (next_state, next_i) = advance_block_comment(state, bytes, i);
                state = next_state;
                i = next_i;
            }
            _ => state = LEX_NORMAL,
        }
    }
    state
}

fn advance_csharp(mut state: u8, bytes: &[u8]) -> u8 {
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        let mode = state & 0x7f;
        match mode {
            LEX_NORMAL => {
                while i < len {
                    match bytes[i] {
                        b'@' => {
                            state = LEX_CS_AT;
                            i += 1;
                            break;
                        }
                        b'"' => {
                            state = LEX_DQ_STRING;
                            i += 1;
                            break;
                        }
                        b'\'' => {
                            state = LEX_SQ_STRING;
                            i += 1;
                            break;
                        }
                        b'/' => {
                            state = LEX_SLASH;
                            i += 1;
                            break;
                        }
                        _ => i += 1,
                    }
                }
            }
            LEX_CS_AT => {
                if bytes[i] == b'"' {
                    state = LEX_CS_VERBATIM;
                    i += 1;
                } else {
                    state = LEX_NORMAL;
                }
            }
            LEX_CS_VERBATIM => {
                if (state & LEX_ESCAPED) != 0 {
                    if bytes[i] == b'"' {
                        state = LEX_CS_VERBATIM;
                        i += 1;
                    } else {
                        state = LEX_NORMAL;
                    }
                    continue;
                }
                while i < len {
                    if bytes[i] == b'"' {
                        if i + 1 >= len {
                            return LEX_CS_VERBATIM | LEX_ESCAPED;
                        }
                        if bytes[i + 1] == b'"' {
                            i += 2;
                            continue;
                        }
                        state = LEX_NORMAL;
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            LEX_DQ_STRING | LEX_SQ_STRING => {
                let quote = if mode == LEX_DQ_STRING { b'"' } else { b'\'' };
                if (state & LEX_ESCAPED) != 0 {
                    state = mode;
                    i += 1;
                    continue;
                }
                while i < len {
                    let b = bytes[i];
                    if b == b'\\' {
                        if i + 1 < len {
                            i += 2;
                            continue;
                        }
                        state = mode | LEX_ESCAPED;
                        i += 1;
                        break;
                    }
                    if b == quote || b == b'\n' {
                        state = LEX_NORMAL;
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            LEX_SLASH => {
                let b = bytes[i];
                if b == b'/' {
                    state = LEX_LINE_COMMENT;
                    i += 1;
                } else if b == b'*' {
                    state = LEX_BLOCK_COMMENT;
                    i += 1;
                } else {
                    state = LEX_NORMAL;
                }
            }
            LEX_LINE_COMMENT => {
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
                if i < len {
                    state = LEX_NORMAL;
                    i += 1;
                }
            }
            LEX_BLOCK_COMMENT => {
                let (next_state, next_i) = advance_block_comment(state, bytes, i);
                state = next_state;
                i = next_i;
            }
            _ => state = LEX_NORMAL,
        }
    }
    state
}

fn advance_html(mut state: u8, bytes: &[u8]) -> u8 {
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        match state {
            LEX_NORMAL => {
                while i < len && bytes[i] != b'<' {
                    i += 1;
                }
                if i < len {
                    state = LEX_HTML_LT;
                    i += 1;
                }
            }
            LEX_HTML_LT => {
                let b = bytes[i];
                if b == b'!' {
                    state = LEX_HTML_LT_BANG;
                    i += 1;
                } else if b == b'/' || b == b'?' || b.is_ascii_alphabetic() {
                    state = LEX_HTML_TAG;
                    i += 1;
                } else if b == b'>' {
                    state = LEX_NORMAL;
                    i += 1;
                } else {
                    state = LEX_NORMAL;
                }
            }
            LEX_HTML_LT_BANG => {
                let b = bytes[i];
                if b == b'-' {
                    state = LEX_HTML_LT_BD;
                } else if b == b'>' {
                    state = LEX_NORMAL;
                } else {
                    state = LEX_HTML_TAG;
                }
                i += 1;
            }
            LEX_HTML_LT_BD => {
                let b = bytes[i];
                if b == b'-' {
                    state = LEX_HTML_COMMENT;
                } else if b == b'>' {
                    state = LEX_NORMAL;
                } else {
                    state = LEX_HTML_TAG;
                }
                i += 1;
            }
            LEX_HTML_COMMENT => {
                while i < len && bytes[i] != b'-' {
                    i += 1;
                }
                if i < len {
                    state = LEX_HTML_COMMENT_D1;
                    i += 1;
                }
            }
            LEX_HTML_COMMENT_D1 => {
                state = if bytes[i] == b'-' {
                    LEX_HTML_COMMENT_D2
                } else {
                    LEX_HTML_COMMENT
                };
                i += 1;
            }
            LEX_HTML_COMMENT_D2 => {
                let b = bytes[i];
                if b == b'>' {
                    state = LEX_NORMAL;
                } else if b != b'-' {
                    state = LEX_HTML_COMMENT;
                }
                i += 1;
            }
            LEX_HTML_TAG => {
                while i < len {
                    match bytes[i] {
                        b'>' => {
                            state = LEX_NORMAL;
                            i += 1;
                            break;
                        }
                        b'"' => {
                            state = LEX_HTML_ATTR_DQ;
                            i += 1;
                            break;
                        }
                        b'\'' => {
                            state = LEX_HTML_ATTR_SQ;
                            i += 1;
                            break;
                        }
                        _ => i += 1,
                    }
                }
            }
            LEX_HTML_ATTR_DQ => {
                while i < len && bytes[i] != b'"' {
                    i += 1;
                }
                if i < len {
                    state = LEX_HTML_TAG;
                    i += 1;
                }
            }
            LEX_HTML_ATTR_SQ => {
                while i < len && bytes[i] != b'\'' {
                    i += 1;
                }
                if i < len {
                    state = LEX_HTML_TAG;
                    i += 1;
                }
            }
            _ => state = LEX_NORMAL,
        }
    }
    state
}

fn advance_markdown(mut state: u8, bytes: &[u8]) -> u8 {
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        if matches!(
            state,
            LEX_MD_BOL | LEX_MD_FENCE_BT_BOL | LEX_MD_FENCE_TL_BOL
        ) {
            let mut j = i;
            let mut spaces = 0usize;
            while j < len && bytes[j] == b' ' && spaces < 3 {
                j += 1;
                spaces += 1;
            }
            if j + 2 < len {
                let b = bytes[j];
                if b == b'`' && bytes[j + 1] == b'`' && bytes[j + 2] == b'`' {
                    state = match state {
                        LEX_MD_BOL => LEX_MD_FENCE_BT_MID,
                        LEX_MD_FENCE_BT_BOL => LEX_MD_MID,
                        _ => LEX_MD_FENCE_TL_MID,
                    };
                    i = j + 3;
                    continue;
                }
                if b == b'~' && bytes[j + 1] == b'~' && bytes[j + 2] == b'~' {
                    state = match state {
                        LEX_MD_BOL => LEX_MD_FENCE_TL_MID,
                        LEX_MD_FENCE_TL_BOL => LEX_MD_MID,
                        _ => LEX_MD_FENCE_BT_MID,
                    };
                    i = j + 3;
                    continue;
                }
            }
            state = match state {
                LEX_MD_BOL => LEX_MD_MID,
                LEX_MD_FENCE_BT_BOL => LEX_MD_FENCE_BT_MID,
                _ => LEX_MD_FENCE_TL_MID,
            };
        }
        while i < len && bytes[i] != b'\n' {
            i += 1;
        }
        if i < len {
            state = match state {
                LEX_MD_MID => LEX_MD_BOL,
                LEX_MD_FENCE_BT_MID => LEX_MD_FENCE_BT_BOL,
                _ => LEX_MD_FENCE_TL_BOL,
            };
            i += 1;
        }
    }
    state
}

// ---------------------------------------------------------------------------
// Streaming code formatters
// ---------------------------------------------------------------------------

#[inline]
fn push_indent(out: &mut String, depth: usize) {
    let d = depth.min(MAX_INDENT_DEPTH);
    if d == 0 {
        return;
    }
    const TABS: &str = "\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t";
    let mut rem = d;
    while rem >= TABS.len() {
        out.push_str(TABS);
        rem -= TABS.len();
    }
    if rem > 0 {
        out.push_str(&TABS[..rem]);
    }
}

pub enum StreamFormatter {
    Json(JsonFormatter),
    Css(CssFormatter),
    Html(HtmlFormatter),
    CLike(CLikeFormatter),
}

impl StreamFormatter {
    pub fn new(lang: &str) -> Option<Self> {
        match lang {
            "json" => Some(Self::Json(JsonFormatter::new())),
            "css" => Some(Self::Css(CssFormatter::new())),
            "html" => Some(Self::Html(HtmlFormatter::new())),
            "javascript" | "jsx" | "typescript" | "tsx" => {
                Some(Self::CLike(CLikeFormatter::new(false)))
            }
            "csharp" => Some(Self::CLike(CLikeFormatter::new(true))),
            _ => None,
        }
    }

    pub fn push(&mut self, chunk: &str, out: &mut String) {
        match self {
            Self::Json(f) => f.push(chunk, out),
            Self::Css(f) => f.push(chunk, out),
            Self::Html(f) => f.push(chunk, out),
            Self::CLike(f) => f.push(chunk, out),
        }
    }

    pub fn finish(&mut self, out: &mut String) {
        match self {
            Self::Json(f) => f.finish(out),
            Self::Css(f) => f.finish(out),
            Self::Html(f) => f.finish(out),
            Self::CLike(f) => f.finish(out),
        }
    }
}

// ---- JSON / JSONC ---------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum JMode {
    Normal,
    String,
    StringEsc,
    Slash,
    LineComment,
    BlockComment,
    BlockStar,
}

pub struct JsonFormatter {
    mode: JMode,
    depth: usize,
    pending_open: u8,
    need_newline: bool,
    saw_newline: bool,
    saw_space: bool,
    last_was_atom: bool,
}

impl JsonFormatter {
    fn new() -> Self {
        Self {
            mode: JMode::Normal,
            depth: 0,
            pending_open: 0,
            need_newline: false,
            saw_newline: false,
            saw_space: false,
            last_was_atom: false,
        }
    }

    #[inline]
    fn before_token(&mut self, out: &mut String) {
        if self.pending_open != 0 {
            self.depth += 1;
            out.push('\n');
            push_indent(out, self.depth);
            self.pending_open = 0;
            self.need_newline = false;
            self.saw_space = false;
            self.saw_newline = false;
            self.last_was_atom = false;
        } else if self.need_newline {
            out.push('\n');
            push_indent(out, self.depth);
            self.need_newline = false;
            self.saw_space = false;
            self.saw_newline = false;
            self.last_was_atom = false;
        }
    }

    #[inline]
    fn emit_closer(&mut self, close_byte: u8, out: &mut String) {
        let ch = if close_byte == b'}' { '}' } else { ']' };
        if (self.pending_open == b'{' && close_byte == b'}')
            || (self.pending_open == b'[' && close_byte == b']')
        {
            out.push(ch);
            self.pending_open = 0;
        } else {
            if self.pending_open != 0 {
                self.depth += 1;
                self.pending_open = 0;
            }
            self.depth = self.depth.saturating_sub(1);
            out.push('\n');
            push_indent(out, self.depth);
            out.push(ch);
        }
        self.need_newline = false;
        self.saw_space = false;
        self.saw_newline = false;
        self.last_was_atom = false;
    }

    fn push(&mut self, chunk: &str, out: &mut String) {
        let bytes = chunk.as_bytes();
        let len = bytes.len();
        let mut i = 0usize;

        while i < len {
            match self.mode {
                JMode::String => {
                    let start = i;
                    while i < len {
                        let b = bytes[i];
                        if b == b'\\' {
                            if i + 1 < len {
                                // Skip escaped byte (if UTF-8 lead byte, continuation bytes
                                // are >= 0x80 and safely skipped by the next iterations).
                                i += 2;
                                continue;
                            }
                            out.push_str(&chunk[start..len]);
                            self.mode = JMode::StringEsc;
                            i = len;
                            break;
                        }
                        if b == b'"' {
                            out.push_str(&chunk[start..=i]);
                            self.mode = JMode::Normal;
                            self.last_was_atom = true;
                            i += 1;
                            break;
                        }
                        i += 1;
                    }
                    if self.mode == JMode::String && start < len {
                        out.push_str(&chunk[start..len]);
                    }
                }
                JMode::StringEsc => {
                    // Consume one full Unicode scalar after trailing `\`.
                    let ch_len = chunk[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                    out.push_str(&chunk[i..i + ch_len]);
                    self.mode = JMode::String;
                    i += ch_len;
                }
                JMode::LineComment => {
                    let start = i;
                    while i < len && bytes[i] != b'\n' {
                        i += 1;
                    }
                    out.push_str(&chunk[start..i]);
                    if i < len {
                        self.mode = JMode::Normal;
                        self.need_newline = true;
                        self.saw_newline = true;
                        self.saw_space = false;
                        self.last_was_atom = false;
                        i += 1;
                    }
                }
                JMode::BlockStar => {
                    let b = bytes[i];
                    if b == b'/' {
                        out.push('/');
                        self.mode = JMode::Normal;
                        i += 1;
                    } else {
                        let ch_len = chunk[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                        out.push_str(&chunk[i..i + ch_len]);
                        self.mode = if b == b'*' {
                            JMode::BlockStar
                        } else {
                            JMode::BlockComment
                        };
                        i += ch_len;
                    }
                }
                JMode::BlockComment => {
                    let start = i;
                    let mut closed = false;
                    while i < len {
                        if bytes[i] == b'*' {
                            if i + 1 >= len {
                                out.push_str(&chunk[start..len]);
                                self.mode = JMode::BlockStar;
                                i = len;
                                closed = true;
                                break;
                            }
                            if bytes[i + 1] == b'/' {
                                out.push_str(&chunk[start..i + 2]);
                                self.mode = JMode::Normal;
                                i += 2;
                                closed = true;
                                break;
                            }
                        }
                        i += 1;
                    }
                    if !closed && start < len {
                        out.push_str(&chunk[start..len]);
                    }
                }
                JMode::Slash => {
                    let b = bytes[i];
                    if b == b'/' {
                        if self.need_newline && !self.saw_newline {
                            out.push_str(" //");
                        } else {
                            self.before_token(out);
                            out.push_str("//");
                        }
                        self.mode = JMode::LineComment;
                        i += 1;
                    } else if b == b'*' {
                        if self.need_newline && !self.saw_newline {
                            out.push_str(" /*");
                        } else {
                            self.before_token(out);
                            out.push_str("/*");
                        }
                        self.mode = JMode::BlockComment;
                        i += 1;
                    } else {
                        self.before_token(out);
                        out.push('/');
                        self.mode = JMode::Normal;
                        self.last_was_atom = false;
                    }
                }
                JMode::Normal => {
                    let b = bytes[i];
                    match b {
                        b' ' | b'\t' | b'\r' | b'\n' => {
                            if b == b'\n' {
                                self.saw_newline = true;
                            }
                            self.saw_space = true;
                            i += 1;
                        }
                        b'"' => {
                            self.before_token(out);
                            if self.last_was_atom && self.saw_space {
                                out.push(' ');
                            }
                            out.push('"');
                            self.mode = JMode::String;
                            self.saw_space = false;
                            self.saw_newline = false;
                            i += 1;
                        }
                        b'{' | b'[' => {
                            self.before_token(out);
                            out.push(b as char);
                            self.pending_open = b;
                            self.saw_space = false;
                            self.saw_newline = false;
                            self.last_was_atom = false;
                            i += 1;
                        }
                        b'}' | b']' => {
                            self.emit_closer(b, out);
                            i += 1;
                        }
                        b',' => {
                            out.push(',');
                            self.need_newline = true;
                            self.saw_space = false;
                            self.saw_newline = false;
                            self.last_was_atom = false;
                            i += 1;
                        }
                        b':' => {
                            out.push_str(": ");
                            self.saw_space = false;
                            self.saw_newline = false;
                            self.last_was_atom = false;
                            i += 1;
                        }
                        b'/' => {
                            self.mode = JMode::Slash;
                            i += 1;
                        }
                        _ => {
                            self.before_token(out);
                            if self.last_was_atom && self.saw_space {
                                out.push(' ');
                            }
                            let start = i;
                            let first_len =
                                chunk[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                            i += first_len;
                            while i < len {
                                let ch = bytes[i];
                                if matches!(
                                    ch,
                                    b' ' | b'\t'
                                        | b'\n'
                                        | b'\r'
                                        | b'"'
                                        | b','
                                        | b':'
                                        | b'['
                                        | b']'
                                        | b'{'
                                        | b'}'
                                        | b'/'
                                ) {
                                    break;
                                }
                                i += 1;
                            }
                            out.push_str(&chunk[start..i]);
                            self.saw_space = false;
                            self.saw_newline = false;
                            self.last_was_atom = true;
                        }
                    }
                }
            }
        }
    }

    fn finish(&mut self, out: &mut String) {
        if self.mode == JMode::Slash {
            self.before_token(out);
            out.push('/');
            self.mode = JMode::Normal;
        }
    }
}

// ---- CSS ------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum CssMode {
    Normal,
    Dq,
    Sq,
    Comment,
}

pub struct CssFormatter {
    mode: CssMode,
    escaped: bool,
    prev_star: bool,
    pending_slash: bool,
    brace_depth: usize,
    paren_depth: usize,
    pending_open: bool,
    need_line_break: bool,
    after_top_block: bool,
    has_output: bool,
    seg: String,
}

impl CssFormatter {
    fn new() -> Self {
        Self {
            mode: CssMode::Normal,
            escaped: false,
            prev_star: false,
            pending_slash: false,
            brace_depth: 0,
            paren_depth: 0,
            pending_open: false,
            need_line_break: false,
            after_top_block: false,
            has_output: false,
            seg: String::new(),
        }
    }

    fn format_segment(s: &str, is_decl: bool) -> String {
        let mut res = String::with_capacity(s.len() + 8);
        let chars: Vec<char> = s.chars().collect();
        let mut in_q: Option<char> = None;
        let mut esc = false;
        let mut in_c = false;
        let mut sp = false;
        let mut p_depth = 0usize;
        let mut formatted_colon = false;

        let mut i = 0usize;
        while i < chars.len() {
            let ch = chars[i];
            if in_c {
                res.push(ch);
                if ch == '*' && i + 1 < chars.len() && chars[i + 1] == '/' {
                    res.push('/');
                    i += 2;
                    in_c = false;
                    continue;
                }
                i += 1;
                continue;
            }
            if let Some(q) = in_q {
                res.push(ch);
                if esc {
                    esc = false;
                } else if ch == '\\' {
                    esc = true;
                } else if ch == q {
                    in_q = None;
                }
                i += 1;
                continue;
            }
            if ch == '/' && i + 1 < chars.len() && chars[i + 1] == '*' {
                if sp && !res.is_empty() {
                    res.push(' ');
                }
                sp = false;
                res.push_str("/*");
                i += 2;
                in_c = true;
                continue;
            }
            if ch == '"' || ch == '\'' {
                if sp && !res.is_empty() {
                    res.push(' ');
                }
                sp = false;
                in_q = Some(ch);
                res.push(ch);
                i += 1;
                continue;
            }
            if matches!(ch, ' ' | '\t' | '\n' | '\r') {
                sp = true;
                i += 1;
                continue;
            }
            if ch == '(' {
                if sp
                    && !res.is_empty()
                    && !res.ends_with(['(', ',', ':', ' ', '\t', '\n'])
                {
                    res.push(' ');
                }
                sp = false;
                p_depth += 1;
                res.push('(');
                i += 1;
                continue;
            }
            if ch == ')' {
                sp = false;
                p_depth = p_depth.saturating_sub(1);
                res.push(')');
                i += 1;
                continue;
            }
            if is_decl && !formatted_colon && p_depth == 0 && ch == ':' {
                while res.ends_with([' ', '\t']) {
                    res.pop();
                }
                res.push_str(": ");
                sp = false;
                formatted_colon = true;
                i += 1;
                continue;
            }
            if ch == ',' && p_depth == 0 {
                while res.ends_with([' ', '\t']) {
                    res.pop();
                }
                res.push_str(", ");
                sp = false;
                i += 1;
                continue;
            }
            if sp && !res.is_empty() && !res.ends_with(' ') && !res.ends_with('(') {
                res.push(' ');
            }
            sp = false;
            res.push(ch);
            i += 1;
        }
        res.trim().to_string()
    }

    fn start_line(&mut self, out: &mut String) {
        if self.pending_open {
            self.brace_depth += 1;
            out.push('\n');
            push_indent(out, self.brace_depth);
            self.pending_open = false;
            self.need_line_break = false;
            self.after_top_block = false;
        } else if self.after_top_block {
            out.push_str("\n\n");
            push_indent(out, self.brace_depth);
            self.after_top_block = false;
            self.need_line_break = false;
        } else if self.need_line_break {
            out.push('\n');
            push_indent(out, self.brace_depth);
            self.need_line_break = false;
        } else if self.has_output {
            out.push('\n');
            push_indent(out, self.brace_depth);
        }
    }

    fn flush_segment(&mut self, is_decl: bool, suffix: &str, out: &mut String) {
        let trimmed = self.seg.trim().to_string();
        self.seg.clear();
        if trimmed.is_empty() && suffix.is_empty() {
            return;
        }
        self.start_line(out);
        if !trimmed.is_empty() {
            out.push_str(&Self::format_segment(&trimmed, is_decl));
            if suffix == "{" {
                out.push_str(" {");
            } else if !suffix.is_empty() {
                out.push_str(suffix);
            }
        } else if !suffix.is_empty() {
            out.push_str(suffix);
        }
        self.has_output = true;
    }

    fn push(&mut self, chunk: &str, out: &mut String) {
        for ch in chunk.chars() {
            if self.mode == CssMode::Comment {
                self.seg.push(ch);
                if self.prev_star && ch == '/' {
                    self.mode = CssMode::Normal;
                    self.prev_star = false;
                    if self.seg.trim_start().starts_with("/*") {
                        self.flush_segment(false, "", out);
                        self.need_line_break = true;
                    }
                } else {
                    self.prev_star = ch == '*';
                }
                continue;
            }
            if matches!(self.mode, CssMode::Dq | CssMode::Sq) {
                self.seg.push(ch);
                if self.escaped {
                    self.escaped = false;
                } else if ch == '\\' {
                    self.escaped = true;
                } else if (self.mode == CssMode::Dq && ch == '"')
                    || (self.mode == CssMode::Sq && ch == '\'')
                {
                    self.mode = CssMode::Normal;
                }
                continue;
            }
            if self.pending_slash {
                self.pending_slash = false;
                if ch == '*' {
                    self.seg.push_str("/*");
                    self.mode = CssMode::Comment;
                    self.prev_star = false;
                    continue;
                }
                self.seg.push('/');
            }
            match ch {
                '/' => {
                    self.pending_slash = true;
                    continue;
                }
                '"' => {
                    self.seg.push(ch);
                    self.mode = CssMode::Dq;
                    continue;
                }
                '\'' => {
                    self.seg.push(ch);
                    self.mode = CssMode::Sq;
                    continue;
                }
                '(' => {
                    self.paren_depth += 1;
                    self.seg.push(ch);
                    continue;
                }
                ')' => {
                    self.paren_depth = self.paren_depth.saturating_sub(1);
                    self.seg.push(ch);
                    continue;
                }
                '{' if self.paren_depth == 0 => {
                    self.flush_segment(false, "{", out);
                    self.pending_open = true;
                    continue;
                }
                '}' if self.paren_depth == 0 => {
                    if !self.seg.trim().is_empty() {
                        self.flush_segment(self.brace_depth > 0, "", out);
                    } else {
                        self.seg.clear();
                    }
                    if self.pending_open {
                        out.push('}');
                        self.pending_open = false;
                    } else {
                        self.brace_depth = self.brace_depth.saturating_sub(1);
                        out.push('\n');
                        push_indent(out, self.brace_depth);
                        out.push('}');
                    }
                    self.has_output = true;
                    if self.brace_depth == 0 {
                        self.after_top_block = true;
                    } else {
                        self.need_line_break = true;
                    }
                    continue;
                }
                ';' if self.paren_depth == 0 => {
                    self.flush_segment(self.brace_depth > 0, ";", out);
                    self.need_line_break = true;
                    continue;
                }
                ',' if self.paren_depth == 0 && self.brace_depth == 0 => {
                    self.flush_segment(false, ",", out);
                    self.need_line_break = true;
                    continue;
                }
                _ => {
                    self.seg.push(ch);
                    if self.seg.len() >= 4096 {
                        self.flush_segment(false, "", out);
                    }
                }
            }
        }
    }

    fn finish(&mut self, out: &mut String) {
        if self.pending_slash {
            self.seg.push('/');
            self.pending_slash = false;
        }
        if !self.seg.trim().is_empty() {
            self.flush_segment(self.brace_depth > 0, "", out);
        }
    }
}

// ---- HTML -----------------------------------------------------------------

fn is_html_void(tag: &str) -> bool {
    matches!(
        tag,
        "area"
            | "base"
            | "br"
            | "col"
            | "embed"
            | "hr"
            | "img"
            | "input"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
    )
}

fn is_html_inline(tag: &str) -> bool {
    matches!(
        tag,
        "a" | "abbr"
            | "b"
            | "bdi"
            | "bdo"
            | "br"
            | "cite"
            | "code"
            | "data"
            | "dfn"
            | "em"
            | "i"
            | "kbd"
            | "mark"
            | "q"
            | "s"
            | "samp"
            | "small"
            | "span"
            | "strong"
            | "sub"
            | "sup"
            | "time"
            | "u"
            | "var"
            | "wbr"
    )
}

fn is_html_raw(tag: &str) -> bool {
    matches!(tag, "pre" | "textarea" | "script" | "style")
}

fn parse_html_tag_name(tag_text: &str) -> String {
    let s = tag_text
        .strip_prefix("</")
        .or_else(|| tag_text.strip_prefix('<'))
        .unwrap_or(tag_text)
        .trim_start();
    let end = s
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == ':' || c == '-'))
        .unwrap_or(s.len());
    s[..end].to_ascii_lowercase()
}

pub struct HtmlFormatter {
    carry: String,
    depth: usize,
    raw_tag: String,
    has_output: bool,
    open_inline_candidate: bool,
    open_candidate_tag: String,
    just_opened_block: bool,
    pending_inline_space: bool,
}

impl HtmlFormatter {
    fn new() -> Self {
        Self {
            carry: String::new(),
            depth: 0,
            raw_tag: String::new(),
            has_output: false,
            open_inline_candidate: false,
            open_candidate_tag: String::new(),
            just_opened_block: false,
            pending_inline_space: false,
        }
    }

    fn write_block_line(&mut self, s: &str, out: &mut String) {
        self.pending_inline_space = false;
        if self.has_output {
            out.push('\n');
        }
        push_indent(out, self.depth);
        out.push_str(s);
        self.has_output = true;
    }

    fn handle_tag(&mut self, tag_text: &str, out: &mut String) {
        if tag_text.starts_with("<!--")
            || tag_text.starts_with("<!")
            || tag_text.starts_with("<?")
        {
            self.open_inline_candidate = false;
            self.open_candidate_tag.clear();
            self.just_opened_block = false;
            self.write_block_line(tag_text, out);
            return;
        }
        let is_close = tag_text.starts_with("</");
        let name = parse_html_tag_name(tag_text);
        let self_close = tag_text.ends_with("/>") || is_html_void(&name);
        let is_inline = is_html_inline(&name);

        if is_close {
            if is_inline && self.open_inline_candidate {
                if self.pending_inline_space {
                    out.push(' ');
                    self.pending_inline_space = false;
                }
                out.push_str(tag_text);
                self.just_opened_block = false;
                return;
            }
            self.depth = self.depth.saturating_sub(1);
            if self.open_inline_candidate && name == self.open_candidate_tag {
                self.pending_inline_space = false;
                out.push_str(tag_text);
                self.open_inline_candidate = false;
                self.open_candidate_tag.clear();
                self.just_opened_block = false;
                return;
            }
            self.open_inline_candidate = false;
            self.open_candidate_tag.clear();
            self.just_opened_block = false;
            self.write_block_line(tag_text, out);
            return;
        }

        if is_inline {
            if !self.has_output {
                self.write_block_line(tag_text, out);
            } else if self.open_inline_candidate {
                if self.pending_inline_space {
                    out.push(' ');
                    self.pending_inline_space = false;
                }
                out.push_str(tag_text);
            } else {
                self.write_block_line(tag_text, out);
                self.open_inline_candidate = true;
                self.open_candidate_tag.clear();
            }
            self.just_opened_block = false;
            return;
        }

        self.open_inline_candidate = false;
        self.open_candidate_tag.clear();
        self.just_opened_block = false;
        self.write_block_line(tag_text, out);

        if is_html_raw(&name) && !self_close {
            self.raw_tag = name;
            return;
        }
        if !self_close {
            self.depth += 1;
            self.open_inline_candidate = true;
            self.open_candidate_tag = name;
            self.just_opened_block = true;
        }
    }

    fn handle_text(&mut self, text: &str, out: &mut String) {
        let mut collapsed = String::with_capacity(text.len());
        let mut prev_ws = false;
        for ch in text.chars() {
            if ch.is_whitespace() {
                if !prev_ws {
                    collapsed.push(' ');
                    prev_ws = true;
                }
            } else {
                collapsed.push(ch);
                prev_ws = false;
            }
        }
        let trimmed = collapsed.trim();
        if trimmed.is_empty() {
            if self.open_inline_candidate && !self.just_opened_block && !collapsed.is_empty() {
                self.pending_inline_space = true;
            }
            return;
        }
        let starts_ws = collapsed.starts_with(' ');
        let ends_ws = collapsed.ends_with(' ');
        if self.open_inline_candidate {
            if !self.just_opened_block && (self.pending_inline_space || starts_ws) {
                out.push(' ');
            }
            self.pending_inline_space = ends_ws;
            self.just_opened_block = false;
            out.push_str(trimmed);
            self.has_output = true;
        } else {
            self.write_block_line(trimmed, out);
            self.open_inline_candidate = true;
            self.open_candidate_tag.clear();
            self.just_opened_block = false;
            self.pending_inline_space = ends_ws;
        }
    }

    fn process(&mut self, chunk: &str, eof: bool, out: &mut String) {
        let mut data = std::mem::take(&mut self.carry);
        data.push_str(chunk);
        let mut pos = 0usize;

        while pos < data.len() {
            if !self.raw_tag.is_empty() {
                let needle = format!("</{}", self.raw_tag);
                let found = data[pos..].to_ascii_lowercase().find(&needle);
                let Some(rel_idx) = found else {
                    if eof {
                        out.push_str(&data[pos..]);
                        self.raw_tag.clear();
                        return;
                    }
                    let mut keep = data.len().saturating_sub(needle.len() + 16).max(pos);
                    while keep < data.len() && !data.is_char_boundary(keep) {
                        keep += 1;
                    }
                    if keep > pos {
                        out.push_str(&data[pos..keep]);
                    }
                    self.carry = data[keep..].to_string();
                    return;
                };
                let idx = pos + rel_idx;
                let Some(rel_gt) = data[idx + needle.len()..].find('>') else {
                    if eof {
                        out.push_str(&data[pos..]);
                        self.raw_tag.clear();
                        return;
                    }
                    out.push_str(&data[pos..idx]);
                    self.carry = data[idx..].to_string();
                    return;
                };
                let close_end = idx + needle.len() + rel_gt;
                out.push_str(&data[pos..=close_end]);
                self.raw_tag.clear();
                pos = close_end + 1;
                continue;
            }

            let Some(rel_lt) = data[pos..].find('<') else {
                if eof {
                    self.handle_text(&data[pos..], out);
                    return;
                }
                if data.len() - pos > 4096 {
                    let mut cut = data.len() - 16;
                    while cut > pos && !data.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    self.handle_text(&data[pos..cut], out);
                    self.carry = data[cut..].to_string();
                } else {
                    self.carry = data[pos..].to_string();
                }
                return;
            };

            let lt = pos + rel_lt;
            if lt > pos {
                self.handle_text(&data[pos..lt], out);
                pos = lt;
            }

            if data[pos..].starts_with("<!--") {
                let Some(rel_end) = data[pos + 4..].find("-->") else {
                    if eof {
                        self.handle_tag(&data[pos..], out);
                        return;
                    }
                    self.carry = data[pos..].to_string();
                    return;
                };
                let end = pos + 4 + rel_end + 3;
                self.handle_tag(&data[pos..end], out);
                pos = end;
                continue;
            }

            if !eof && data.len() - pos < 4 && "<!--".starts_with(&data[pos..]) {
                self.carry = data[pos..].to_string();
                return;
            }

            let bytes = data.as_bytes();
            let mut q = 0u8;
            let mut end: Option<usize> = None;
            for (j, &b) in bytes.iter().enumerate().skip(pos + 1) {
                if q != 0 {
                    if b == q {
                        q = 0;
                    }
                } else if b == b'"' || b == b'\'' {
                    q = b;
                } else if b == b'>' {
                    end = Some(j);
                    break;
                }
            }
            let Some(end_idx) = end else {
                if eof {
                    self.handle_text(&data[pos..], out);
                    return;
                }
                if data.len() - pos > 16384 {
                    self.handle_text(&data[pos..pos + 1], out);
                    pos += 1;
                    continue;
                }
                self.carry = data[pos..].to_string();
                return;
            };
            self.handle_tag(&data[pos..=end_idx], out);
            pos = end_idx + 1;
        }
    }

    fn push(&mut self, chunk: &str, out: &mut String) {
        self.process(chunk, false, out);
    }

    fn finish(&mut self, out: &mut String) {
        self.process("", true, out);
    }
}

// ---- C-like (JS / TS / JSX / TSX / C#) ------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum CMode {
    Normal,
    Dq,
    Sq,
    Tpl,
    Regex,
    RegexClass,
    LineComment,
    BlockComment,
    CsVerbatim,
}

fn is_regex_prev_kw(w: &str) -> bool {
    matches!(
        w,
        "return"
            | "case"
            | "throw"
            | "in"
            | "of"
            | "typeof"
            | "void"
            | "delete"
            | "new"
            | "yield"
            | "await"
            | "else"
            | "do"
    )
}

fn is_attach_after_brace(w: &str) -> bool {
    matches!(w, "else" | "catch" | "finally")
}

fn is_control_space_kw(w: &str) -> bool {
    matches!(
        w,
        "if" | "for" | "foreach" | "while" | "switch" | "catch" | "using" | "lock"
    )
}

fn is_ident_start_byte(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$' || b >= 0x80
}

fn is_ident_part_byte(b: u8) -> bool {
    is_ident_start_byte(b) || b.is_ascii_digit()
}

pub struct CLikeFormatter {
    is_csharp: bool,
    mode: CMode,
    escaped: bool,
    prev_star: bool,
    verbatim_quote: bool,
    pending_slash: bool,
    pending_at: bool,
    brace_depth: usize,
    paren_depth: usize,
    bracket_depth: usize,
    has_output: bool,
    at_line_start: bool,
    pending_open_brace: bool,
    after_close_brace: bool,
    need_newline: bool,
    pending_blank_line: bool,
    saw_newline: bool,
    saw_space: bool,
    last_word: String,
    last_char: u8,
    can_start_regex: bool,
}

impl CLikeFormatter {
    fn new(is_csharp: bool) -> Self {
        Self {
            is_csharp,
            mode: CMode::Normal,
            escaped: false,
            prev_star: false,
            verbatim_quote: false,
            pending_slash: false,
            pending_at: false,
            brace_depth: 0,
            paren_depth: 0,
            bracket_depth: 0,
            has_output: false,
            at_line_start: true,
            pending_open_brace: false,
            after_close_brace: false,
            need_newline: false,
            pending_blank_line: false,
            saw_newline: false,
            saw_space: false,
            last_word: String::new(),
            last_char: 0,
            can_start_regex: true,
        }
    }

    #[inline]
    fn current_indent(&self) -> usize {
        self.brace_depth + self.paren_depth + self.bracket_depth
    }

    fn write_line_start(&mut self, out: &mut String) {
        if self.pending_open_brace {
            self.brace_depth += 1;
            self.pending_open_brace = false;
            out.push('\n');
            push_indent(out, self.current_indent());
        } else if self.has_output {
            if self.pending_blank_line {
                out.push_str("\n\n");
            } else {
                out.push('\n');
            }
            push_indent(out, self.current_indent());
        } else {
            push_indent(out, self.current_indent());
        }
        self.at_line_start = false;
        self.need_newline = false;
        self.after_close_brace = false;
        self.pending_blank_line = false;
        self.saw_newline = false;
        self.saw_space = false;
    }

    fn before_normal_token(&mut self, next_word: &str, next_byte: u8, out: &mut String) {
        if self.pending_open_brace {
            self.write_line_start(out);
            return;
        }
        if self.after_close_brace {
            let attach_word = (!next_word.is_empty() && is_attach_after_brace(next_word))
                || (next_word == "while" && !self.saw_newline);
            let attach = attach_word
                || matches!(
                    next_byte,
                    b';' | b',' | b')' | b']' | b'.' | b'?' | b':'
                );
            if attach {
                self.after_close_brace = false;
                self.need_newline = false;
                if attach_word {
                    out.push(' ');
                }
                self.saw_space = false;
                self.saw_newline = false;
                return;
            }
            self.write_line_start(out);
            return;
        }
        if self.need_newline || self.at_line_start || self.saw_newline {
            self.write_line_start(out);
            return;
        }
        if self.saw_space {
            if self.last_char != 0
                && !matches!(self.last_char, b'(' | b'[' | b'{' | b'.' | b'\n')
                && !matches!(next_byte, b';' | b',' | b')' | b']')
            {
                out.push(' ');
            }
            self.saw_space = false;
        }
    }

    fn push(&mut self, chunk: &str, out: &mut String) {
        let bytes = chunk.as_bytes();
        let len = bytes.len();
        let mut i = 0usize;

        while i < len {
            match self.mode {
                CMode::Dq | CMode::Sq | CMode::Tpl => {
                    let quote = match self.mode {
                        CMode::Dq => b'"',
                        CMode::Sq => b'\'',
                        _ => b'`',
                    };
                    let start = i;
                    while i < len {
                        let b = bytes[i];
                        if self.escaped {
                            self.escaped = false;
                            let ch_len =
                                chunk[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                            i += ch_len;
                            continue;
                        }
                        if b == b'\\' {
                            self.escaped = true;
                            i += 1;
                            continue;
                        }
                        if b == quote {
                            out.push_str(&chunk[start..=i]);
                            self.mode = CMode::Normal;
                            self.last_word.clear();
                            self.last_char = b;
                            self.can_start_regex = false;
                            self.has_output = true;
                            i += 1;
                            break;
                        }
                        i += 1;
                    }
                    if self.mode != CMode::Normal && start < len {
                        out.push_str(&chunk[start..len]);
                        self.has_output = true;
                    }
                }
                CMode::CsVerbatim => {
                    let start = i;
                    if self.verbatim_quote {
                        self.verbatim_quote = false;
                        if bytes[i] == b'"' {
                            out.push('"');
                            i += 1;
                            continue;
                        }
                        self.mode = CMode::Normal;
                        self.last_char = b'"';
                        self.last_word.clear();
                        self.can_start_regex = false;
                        continue;
                    }
                    let mut done = false;
                    while i < len {
                        if bytes[i] == b'"' {
                            if i + 1 >= len {
                                out.push_str(&chunk[start..len]);
                                self.verbatim_quote = true;
                                i = len;
                                done = true;
                                break;
                            }
                            if bytes[i + 1] == b'"' {
                                i += 2;
                                continue;
                            }
                            out.push_str(&chunk[start..=i]);
                            self.mode = CMode::Normal;
                            self.last_char = b'"';
                            self.last_word.clear();
                            self.can_start_regex = false;
                            i += 1;
                            done = true;
                            break;
                        }
                        i += 1;
                    }
                    if !done && start < len {
                        out.push_str(&chunk[start..len]);
                    }
                }
                CMode::Regex | CMode::RegexClass => {
                    let start = i;
                    while i < len {
                        let b = bytes[i];
                        if self.escaped {
                            self.escaped = false;
                            let ch_len =
                                chunk[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                            i += ch_len;
                            continue;
                        }
                        if b == b'\\' {
                            self.escaped = true;
                            i += 1;
                            continue;
                        }
                        if self.mode == CMode::RegexClass {
                            if b == b']' {
                                self.mode = CMode::Regex;
                            }
                            i += 1;
                            continue;
                        }
                        if b == b'[' {
                            self.mode = CMode::RegexClass;
                            i += 1;
                            continue;
                        }
                        if b == b'/' || b == b'\n' {
                            out.push_str(&chunk[start..=i]);
                            self.mode = CMode::Normal;
                            self.last_char = b;
                            self.last_word.clear();
                            self.can_start_regex = false;
                            i += 1;
                            break;
                        }
                        i += 1;
                    }
                    if matches!(self.mode, CMode::Regex | CMode::RegexClass) && start < len {
                        out.push_str(&chunk[start..len]);
                    }
                }
                CMode::LineComment => {
                    let start = i;
                    while i < len && bytes[i] != b'\n' {
                        i += 1;
                    }
                    if i < len {
                        out.push_str(chunk[start..i].trim_end());
                        self.mode = CMode::Normal;
                        self.need_newline = true;
                        self.saw_newline = true;
                        self.saw_space = false;
                        self.last_char = b'\n';
                        self.last_word.clear();
                        i += 1;
                    } else {
                        out.push_str(&chunk[start..len]);
                    }
                }
                CMode::BlockComment => {
                    let start = i;
                    if self.prev_star {
                        self.prev_star = false;
                        if bytes[i] == b'/' {
                            out.push('/');
                            self.mode = CMode::Normal;
                            self.last_char = b'/';
                            self.last_word.clear();
                            i += 1;
                            continue;
                        }
                        if bytes[i] == b'*' {
                            self.prev_star = true;
                        }
                        let ch_len = chunk[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                        out.push_str(&chunk[i..i + ch_len]);
                        i += ch_len;
                        continue;
                    }
                    let mut done = false;
                    while i < len {
                        if bytes[i] == b'*' {
                            if i + 1 >= len {
                                out.push_str(&chunk[start..len]);
                                self.prev_star = true;
                                i = len;
                                done = true;
                                break;
                            }
                            if bytes[i + 1] == b'/' {
                                out.push_str(&chunk[start..i + 2]);
                                self.mode = CMode::Normal;
                                self.last_char = b'/';
                                self.last_word.clear();
                                i += 2;
                                done = true;
                                break;
                            }
                        }
                        i += 1;
                    }
                    if !done && start < len {
                        out.push_str(&chunk[start..len]);
                    }
                }
                CMode::Normal => {
                    if self.pending_at {
                        self.pending_at = false;
                        if bytes[i] == b'"' {
                            self.before_normal_token("", b'@', out);
                            out.push_str("@\"");
                            self.mode = CMode::CsVerbatim;
                            self.has_output = true;
                            i += 1;
                            continue;
                        }
                        self.before_normal_token("", b'@', out);
                        out.push('@');
                        self.has_output = true;
                        self.last_char = b'@';
                        self.last_word.clear();
                    }

                    if self.pending_slash {
                        self.pending_slash = false;
                        let b = bytes[i];
                        if b == b'/' {
                            if !self.at_line_start && !self.saw_newline && self.has_output {
                                if self.pending_open_brace {
                                    self.brace_depth += 1;
                                    self.pending_open_brace = false;
                                }
                                out.push_str(" //");
                            } else {
                                self.before_normal_token("", b'/', out);
                                out.push_str("//");
                            }
                            self.mode = CMode::LineComment;
                            self.has_output = true;
                            i += 1;
                            continue;
                        }
                        if b == b'*' {
                            if !self.at_line_start
                                && !self.saw_newline
                                && !self.pending_open_brace
                                && !self.need_newline
                                && !self.after_close_brace
                                && self.has_output
                            {
                                out.push_str(" /*");
                            } else {
                                self.before_normal_token("", b'/', out);
                                out.push_str("/*");
                            }
                            self.mode = CMode::BlockComment;
                            self.prev_star = false;
                            self.has_output = true;
                            i += 1;
                            continue;
                        }
                        if !self.is_csharp && self.can_start_regex {
                            self.before_normal_token("", b'/', out);
                            out.push('/');
                            self.mode = CMode::Regex;
                            self.escaped = false;
                            self.has_output = true;
                            continue;
                        }
                        self.before_normal_token("", b'/', out);
                        out.push('/');
                        self.has_output = true;
                        self.last_char = b'/';
                        self.last_word.clear();
                        self.can_start_regex = true;
                        continue;
                    }

                    let b = bytes[i];
                    if b == b'#' && (!self.has_output || self.at_line_start || self.saw_newline) {
                        if self.has_output {
                            self.write_line_start(out);
                        } else {
                            self.at_line_start = false;
                        }
                        out.push('#');
                        self.mode = CMode::LineComment;
                        self.has_output = true;
                        i += 1;
                        continue;
                    }

                    match b {
                        b' ' | b'\t' | b'\r' => {
                            self.saw_space = true;
                            i += 1;
                        }
                        b'\n' => {
                            if self.saw_newline
                                && !self.pending_open_brace
                                && !self.at_line_start
                            {
                                self.pending_blank_line = true;
                            }
                            self.saw_newline = true;
                            self.saw_space = false;
                            i += 1;
                        }
                        b'/' => {
                            self.pending_slash = true;
                            i += 1;
                        }
                        b'@' if self.is_csharp => {
                            self.pending_at = true;
                            i += 1;
                        }
                        b'"' | b'\'' => {
                            self.before_normal_token("", b, out);
                            out.push(b as char);
                            self.mode = if b == b'"' { CMode::Dq } else { CMode::Sq };
                            self.escaped = false;
                            self.has_output = true;
                            i += 1;
                        }
                        b'`' if !self.is_csharp => {
                            self.before_normal_token("", b, out);
                            out.push('`');
                            self.mode = CMode::Tpl;
                            self.escaped = false;
                            self.has_output = true;
                            i += 1;
                        }
                        b'{' => {
                            if self.pending_open_brace
                                || self.after_close_brace
                                || self.need_newline
                                || self.at_line_start
                            {
                                self.write_line_start(out);
                            } else if self.has_output
                                && !matches!(self.last_char, b'(' | b'[' | b'{' | b'\n' | b' ')
                            {
                                out.push(' ');
                            }
                            out.push('{');
                            self.has_output = true;
                            self.pending_open_brace = true;
                            self.saw_space = false;
                            self.saw_newline = false;
                            self.last_char = b'{';
                            self.last_word.clear();
                            self.can_start_regex = true;
                            i += 1;
                        }
                        b'}' => {
                            if self.pending_open_brace {
                                out.push('}');
                                self.pending_open_brace = false;
                            } else {
                                self.brace_depth = self.brace_depth.saturating_sub(1);
                                out.push('\n');
                                push_indent(out, self.current_indent());
                                out.push('}');
                            }
                            self.has_output = true;
                            self.at_line_start = false;
                            self.need_newline = false;
                            self.after_close_brace = true;
                            self.pending_blank_line = false;
                            self.saw_space = false;
                            self.saw_newline = false;
                            self.last_char = b'}';
                            self.last_word.clear();
                            self.can_start_regex = true;
                            i += 1;
                        }
                        b';' => {
                            if self.pending_open_brace {
                                self.write_line_start(out);
                            } else if self.after_close_brace {
                                self.after_close_brace = false;
                            } else if self.at_line_start {
                                self.write_line_start(out);
                            }
                            out.push(';');
                            self.has_output = true;
                            self.last_char = b';';
                            self.last_word.clear();
                            self.can_start_regex = true;
                            self.saw_space = false;
                            self.saw_newline = false;
                            if self.paren_depth == 0 {
                                self.need_newline = true;
                            } else {
                                self.saw_space = true;
                            }
                            i += 1;
                        }
                        b',' => {
                            if self.pending_open_brace {
                                self.write_line_start(out);
                            } else if self.after_close_brace {
                                self.after_close_brace = false;
                            } else if self.at_line_start {
                                self.write_line_start(out);
                            }
                            out.push(',');
                            self.has_output = true;
                            self.last_char = b',';
                            self.last_word.clear();
                            self.can_start_regex = true;
                            self.saw_newline = false;
                            self.saw_space = true;
                            i += 1;
                        }
                        b'(' => {
                            if !self.last_word.is_empty()
                                && is_control_space_kw(&self.last_word)
                                && !self.at_line_start
                                && !self.saw_newline
                            {
                                self.saw_space = true;
                            }
                            self.before_normal_token("", b'(', out);
                            out.push('(');
                            self.paren_depth += 1;
                            self.has_output = true;
                            self.last_char = b'(';
                            self.last_word.clear();
                            self.can_start_regex = true;
                            i += 1;
                        }
                        b')' => {
                            self.paren_depth = self.paren_depth.saturating_sub(1);
                            if self.saw_newline
                                || self.at_line_start
                                || self.need_newline
                                || self.pending_open_brace
                            {
                                self.write_line_start(out);
                            } else {
                                self.after_close_brace = false;
                                self.saw_space = false;
                            }
                            out.push(')');
                            self.has_output = true;
                            self.last_char = b')';
                            self.last_word.clear();
                            self.can_start_regex = false;
                            i += 1;
                        }
                        b'[' => {
                            self.before_normal_token("", b'[', out);
                            out.push('[');
                            self.bracket_depth += 1;
                            self.has_output = true;
                            self.last_char = b'[';
                            self.last_word.clear();
                            self.can_start_regex = true;
                            i += 1;
                        }
                        b']' => {
                            self.bracket_depth = self.bracket_depth.saturating_sub(1);
                            if self.saw_newline
                                || self.at_line_start
                                || self.need_newline
                                || self.pending_open_brace
                            {
                                self.write_line_start(out);
                            } else {
                                self.after_close_brace = false;
                                self.saw_space = false;
                            }
                            out.push(']');
                            self.has_output = true;
                            self.last_char = b']';
                            self.last_word.clear();
                            self.can_start_regex = false;
                            i += 1;
                        }
                        _ if is_ident_start_byte(b) => {
                            let start = i;
                            let first_len =
                                chunk[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                            i += first_len;
                            while i < len && is_ident_part_byte(bytes[i]) {
                                i += 1;
                            }
                            let word = &chunk[start..i];
                            self.before_normal_token(word, bytes[start], out);
                            out.push_str(word);
                            self.has_output = true;
                            self.last_word.clear();
                            self.last_word.push_str(word);
                            self.last_char = bytes[i - 1];
                            self.can_start_regex = is_regex_prev_kw(word);
                        }
                        b'0'..=b'9' => {
                            let start = i;
                            i += 1;
                            while i < len {
                                let d = bytes[i];
                                if d.is_ascii_alphanumeric() || d == b'_' || d == b'.' {
                                    i += 1;
                                } else {
                                    break;
                                }
                            }
                            let num = &chunk[start..i];
                            self.before_normal_token("", b, out);
                            out.push_str(num);
                            self.has_output = true;
                            self.last_word.clear();
                            self.last_char = bytes[i - 1];
                            self.can_start_regex = false;
                        }
                        _ => {
                            let ch_len =
                                chunk[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
                            self.before_normal_token("", b, out);
                            out.push_str(&chunk[i..i + ch_len]);
                            self.has_output = true;
                            self.last_word.clear();
                            self.last_char = b;
                            self.can_start_regex = matches!(
                                b,
                                b'=' | b'!'
                                    | b'?'
                                    | b':'
                                    | b'&'
                                    | b'|'
                                    | b'^'
                                    | b'~'
                                    | b'+'
                                    | b'-'
                                    | b'*'
                                    | b'%'
                                    | b'<'
                                    | b'>'
                            );
                            i += ch_len;
                        }
                    }
                }
            }
        }
    }

    fn finish(&mut self, out: &mut String) {
        if self.pending_at {
            self.before_normal_token("", b'@', out);
            out.push('@');
            self.pending_at = false;
        }
        if self.pending_slash {
            self.before_normal_token("", b'/', out);
            out.push('/');
            self.pending_slash = false;
        }
    }
}
