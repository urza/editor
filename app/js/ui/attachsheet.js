// @ts-check
// Phone thumb-zone Attach bottom sheet (html.phone).
// Two side-by-side top tiles (Camera, Photos) above three rows (Voice memo,
// Paste media, File). Every action triggers synchronously inside the tap
// gesture so mobile browsers allow file pickers, microphone, and clipboard.

import { onPhoneModeChange, watchBack } from "./shell.js";

const SVG_NS = "http://www.w3.org/2000/svg";

/** @param {string} markup */
function sheetIcon(markup) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "attach-sheet-icon");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.innerHTML = markup;
  return svg;
}

const ICONS = {
  camera:
    '<path d="M2 5.2h2.2l1.1-1.6h5.4l1.1 1.6H14v7.6H2z"/><circle cx="8" cy="9" r="2.3"/>',
  photos:
    '<rect x="2" y="2.8" width="12" height="10.4" rx="1.4"/><circle cx="5.4" cy="6.1" r="1.1"/><path d="M2.4 11.6l3.4-3.2 2.5 2.3 2.1-1.9 3.2 2.8"/>',
  mic:
    '<rect x="5.8" y="2" width="4.4" height="7.2" rx="2.2"/><path d="M3.6 7.4a4.4 4.4 0 0 0 8.8 0M8 11.8v2.4"/>',
  paste:
    '<rect x="4" y="3.2" width="8" height="10.8" rx="1.2"/><path d="M6 2h4v2.2H6z"/>',
  file:
    '<path d="M3.8 1.8h5.4l3 3v9.4H3.8z"/><path d="M9.2 1.8v3h3"/>',
};

/**
 * @param {ReturnType<import("./media.js").mountNoteMedia>} media
 */
export function mountAttachSheet(media) {
  const scrim = /** @type {HTMLElement} */ (document.getElementById("attach-sheet-scrim"));
  const sheet = /** @type {HTMLElement} */ (document.getElementById("attach-sheet"));

  let openState = false;
  /** @type {string | undefined} */
  let currentTargetId;
  let stopBack = () => {};

  function close() {
    if (!openState) return;
    openState = false;
    currentTargetId = undefined;
    stopBack();
    stopBack = () => {};
    scrim.hidden = true;
    sheet.hidden = true;
  }

  /** @param {string} label @param {string} icon @param {() => void} onClick */
  function makeTile(label, icon, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "attach-sheet-tile";
    const span = document.createElement("span");
    span.textContent = label;
    btn.append(sheetIcon(icon), span);
    btn.addEventListener("click", () => {
      const targetId = currentTargetId;
      close();
      onClick(targetId);
    });
    return btn;
  }

  /** @param {string} label @param {string} hint @param {string} icon @param {(targetId?: string) => void} onClick */
  function makeRow(label, hint, icon, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "attach-sheet-row";
    const name = document.createElement("span");
    name.textContent = label;
    const hintEl = document.createElement("span");
    hintEl.className = "attach-sheet-hint";
    hintEl.textContent = hint;
    btn.append(sheetIcon(icon), name, hintEl);
    btn.addEventListener("click", () => {
      const targetId = currentTargetId;
      close();
      onClick(targetId);
    });
    return btn;
  }

  // Build static sheet structure once.
  const grid = document.createElement("div");
  grid.className = "attach-sheet-grid";
  grid.append(
    makeTile("Camera", ICONS.camera, (targetId) => {
      media.pickFiles({ accept: "image/*", capture: "environment", multiple: false, targetId });
    }),
    makeTile("Photos", ICONS.photos, (targetId) => {
      media.pickFiles({
        accept: "image/*,video/*,.heic,.heif,.mkv,.mov",
        multiple: true,
        targetId,
      });
    })
  );

  const voiceRow = makeRow("Voice memo", "up to 5 min", ICONS.mic, (targetId) => {
    media.startVoiceMemo(targetId);
  });
  const pasteRow = makeRow("Paste media", "clipboard", ICONS.paste, (targetId) => {
    void media.pasteFromClipboard(targetId);
  });
  const fileRow = makeRow("File", "PDF, ZIP, any", ICONS.file, (targetId) => {
    media.pickFiles({ multiple: true, targetId });
  });

  sheet.replaceChildren(grid, voiceRow, pasteRow, fileRow);

  scrim.addEventListener("click", close);
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && openState) {
      event.preventDefault();
      close();
    }
  });
  onPhoneModeChange((phone) => {
    if (!phone && openState) close();
  });

  /** @param {string} [targetId] */
  function open(targetId) {
    currentTargetId = targetId;
    openState = true;
    stopBack();
    stopBack = watchBack(close);
    scrim.hidden = false;
    sheet.hidden = false;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement) focused.blur();
  }

  return { open, close, isOpen: () => openState };
}
