// @ts-check
// Pure filename logic for desktop space folders: local-time timestamp prefix,
// 60-character full-line Unicode slugging, Windows reserved-name guard, and
// case-insensitive `-2` / `-3` collision picking.

import { RESERVED } from "./backup.js";

const SLUG_MAX = 60;

/** @param {number} n */
function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

/**
 * Format an epoch ms timestamp in local time as `yyyy-MM-dd-HH-mm`.
 * @param {number} [ms]
 * @returns {string}
 */
export function formatTimestamp(ms) {
  const safe = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : Date.now();
  const d = new Date(safe);
  const year = String(d.getFullYear()).padStart(4, "0");
  return (
    year +
    "-" +
    pad2(d.getMonth() + 1) +
    "-" +
    pad2(d.getDate()) +
    "-" +
    pad2(d.getHours()) +
    "-" +
    pad2(d.getMinutes())
  );
}

/**
 * Extract the full first non-blank line of a note body (never truncated to
 * sidebar width), scanning in slices so large notes do not split into arrays.
 * @param {string} [text]
 * @returns {string}
 */
export function fullFirstLine(text) {
  if (typeof text !== "string" || !text) return "";
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    let nl = text.indexOf("\n", pos);
    if (nl < 0) nl = len;
    const line = text.slice(pos, nl).trim();
    if (line) return line;
    pos = nl + 1;
  }
  return "";
}

/**
 * Turn a custom title or first line into a filesystem-safe lowercase Unicode
 * slug capped at 60 characters on a word boundary (`-`).
 * @param {{ title?: string, text?: string }} source
 * @returns {string}
 */
export function buildSlug({ title, text } = {}) {
  const hasTitle = typeof title === "string" && title.trim().length > 0;
  let raw = hasTitle ? title.trim() : fullFirstLine(text);
  if (!raw) return "";
  // Strip leading Markdown heading `#` marks from line 1, never from an
  // explicit user title.
  if (!hasTitle) raw = raw.replace(/^#+\s*/, "");
  let slug = raw
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length > SLUG_MAX) {
    const cut = slug.slice(0, SLUG_MAX);
    // If character SLUG_MAX is `-`, `cut` already lands on a word boundary.
    if (slug[SLUG_MAX] === "-") {
      slug = cut;
    } else {
      const lastDash = cut.lastIndexOf("-");
      slug = lastDash > 0 ? cut.slice(0, lastDash) : cut;
    }
    slug = slug.replace(/-+$/g, "");
  }
  if (!slug) return "";
  // Guard Windows reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9).
  if (RESERVED.test(slug)) slug += "_";
  return slug;
}

/**
 * Pick a unique filename inside a space folder, checking case-insensitively
 * against `existingLower` (a Set of lowercase filenames already in the folder)
 * and adding the chosen name to `existingLower`.
 *
 * @param {{
 *   createdAt?: number,
 *   title?: string,
 *   text?: string,
 *   ext: ".md" | ".md.age",
 *   existingLower: Set<string>,
 *   includeSlug?: boolean,
 *   preferredStem?: string,
 * }} opts
 * @returns {string}
 */
export function pickSpaceFileName({
  createdAt,
  title,
  text,
  ext,
  existingLower,
  includeSlug = true,
  preferredStem,
}) {
  let stem;
  if (preferredStem) {
    stem = preferredStem;
  } else {
    const stamp = formatTimestamp(createdAt);
    const slug = includeSlug ? buildSlug({ title, text }) : "";
    stem = slug ? `${stamp}-${slug}` : stamp;
  }
  if (RESERVED.test(stem)) stem += "_";
  let candidate = stem + ext;
  if (!existingLower.has(candidate.toLowerCase())) {
    existingLower.add(candidate.toLowerCase());
    return candidate;
  }
  for (let n = 2; ; n++) {
    candidate = `${stem}-${n}${ext}`;
    if (!existingLower.has(candidate.toLowerCase())) {
      existingLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

/**
 * Strip `.md.age`, `.age`, or `.md` (or any final extension) to obtain a base
 * stem when preserving a space-managed file's name across a folder move or
 * format switch.
 * @param {string} fileName
 * @returns {string}
 */
export function stemOfSpaceFile(fileName) {
  if (/\.md\.age$/i.test(fileName)) return fileName.slice(0, -7);
  if (/\.age$/i.test(fileName)) {
    const inner = fileName.slice(0, -4);
    const dot = inner.lastIndexOf(".");
    return dot > 0 ? inner.slice(0, dot) : inner;
  }
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}
