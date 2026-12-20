// @ts-check
// Full-screen black overlay image viewer, ported from urza/yap gallery.js.
// Supports swipe left/right, i/N counter, double-tap and pinch zoom, pull-down
// to close, and Remove, Copy (PNG), Share (phone Web Share API), Save, Close.

import { watchBack } from "./shell.js";
import { ensureFullUrl, ensureThumbUrl, getThumbUrlSync, readPlainAttachmentBytes } from "../files/store.js";

const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 25;
const DRAG_CLOSE_PX = 120;
const DRAG_FADE_PX = 300;
const HINT_MS = 2200;

const CAN_COPY_PNG =
  typeof navigator.clipboard?.write === "function" &&
  typeof window.ClipboardItem === "function" &&
  (typeof ClipboardItem.supports !== "function" || ClipboardItem.supports("image/png"));

const CAN_SHARE_FILES = typeof navigator.share === "function" && typeof navigator.canShare === "function";

/** @type {{ close: () => void, noteId: string } | null} */
let activeViewer = null;

/** Close any open image viewer (for example on lock or note switch). */
export function closeGallery() {
  activeViewer?.close();
}

/**
 * Draw an image element to a PNG Blob for universal clipboard image copy.
 * @param {HTMLImageElement} img
 * @returns {Promise<Blob>}
 */
function imageElementToPng(img) {
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.reject(new Error("no 2d context"));
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      canvas.width = canvas.height = 0;
      if (!blob) reject(new Error("canvas encode failed"));
      else resolve(blob.type === "image/png" ? blob : new Blob([blob], { type: "image/png" }));
    }, "image/png");
  });
}

/**
 * Copy one picture attachment to the clipboard as PNG (synchronous ClipboardItem
 * promise so Safari preserves the user gesture).
 * @param {import("../storage/idb.js").BufferRecord | undefined} record
 * @param {import("../files/store.js").LocalAttachment} entry
 * @param {HTMLImageElement | null} [readyImg]
 */
export function copyPictureToClipboard(record, entry, readyImg = null) {
  if (!CAN_COPY_PNG) return Promise.reject(new Error("clipboard image copy unavailable"));
  const pngPromise = (async () => {
    if (readyImg && readyImg.complete && readyImg.naturalWidth > 0 && readyImg.dataset.full === "1") {
      return imageElementToPng(readyImg);
    }
    const url = await ensureFullUrl(record, entry, { download: true });
    const img = new Image();
    img.src = url;
    await img.decode();
    return imageElementToPng(img);
  })();
  try {
    return navigator.clipboard.write([new ClipboardItem({ "image/png": pngPromise })]);
  } catch (err) {
    pngPromise.catch(() => {});
    return Promise.reject(err);
  }
}

export function canCopyImage() {
  return CAN_COPY_PNG;
}

/**
 * @param {{
 *   record: import("../storage/idb.js").BufferRecord | undefined,
 *   pictures: import("../files/store.js").LocalAttachment[],
 *   startIndex?: number,
 *   canRemove?: boolean,
 *   onSave: (entry: import("../files/store.js").LocalAttachment) => Promise<void> | void,
 *   onRemove?: (entry: import("../files/store.js").LocalAttachment) => Promise<void> | void,
 * }} opts
 */
export function openGallery({ record, pictures, startIndex = 0, canRemove = true, onSave, onRemove }) {
  activeViewer?.close();
  if (!pictures.length) return () => {};

  const items = [...pictures];
  let currentIndex = Math.max(0, Math.min(startIndex, items.length - 1));
  let closed = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let hintTimer;
  let pinchScale = 1;

  const modal = document.createElement("div");
  modal.id = "gallery-viewer";
  modal.className = "gallery-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-label", "Image viewer");

  const topbar = document.createElement("div");
  topbar.className = "gallery-topbar";

  const counter = document.createElement("span");
  counter.className = "gallery-counter";

  const actions = document.createElement("div");
  actions.className = "gallery-actions";

  /** @param {string} label @param {string} cls */
  const makeBtn = (label, cls) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "gallery-btn " + cls;
    b.textContent = label;
    return b;
  };

  const removeBtn = canRemove && onRemove ? makeBtn("Remove", "danger") : null;
  const copyBtn = CAN_COPY_PNG ? makeBtn("Copy", "") : null;
  const shareBtn = CAN_SHARE_FILES ? makeBtn("Share", "") : null;
  const saveBtn = makeBtn("Save", "");
  const closeBtn = makeBtn("×", "close");
  closeBtn.title = "Close (Esc)";
  closeBtn.setAttribute("aria-label", "Close");

  if (removeBtn) actions.append(removeBtn);
  if (copyBtn) actions.append(copyBtn);
  if (shareBtn) actions.append(shareBtn);
  actions.append(saveBtn, closeBtn);
  topbar.append(counter, actions);

  const strip = document.createElement("div");
  strip.className = "gallery-strip";

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "gallery-nav prev";
  prevBtn.textContent = "‹";
  prevBtn.setAttribute("aria-label", "Previous image");

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "gallery-nav next";
  nextBtn.textContent = "›";
  nextBtn.setAttribute("aria-label", "Next image");

  const hint = document.createElement("div");
  hint.className = "gallery-hint";
  hint.hidden = true;

  modal.append(topbar, strip, prevBtn, nextBtn, hint);

  /** @type {HTMLElement[]} */
  const stages = [];
  /** @type {Set<string>} */
  const loadedFull = new Set();

  /** @param {string} text */
  function showHint(text) {
    hint.textContent = text;
    hint.hidden = false;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => {
      hint.hidden = true;
    }, HINT_MS);
  }

  /** @param {number} index */
  function loadFullFor(index) {
    const entry = items[index];
    const stage = stages[index];
    const img = stage?.querySelector("img");
    if (!entry || !stage || !img || loadedFull.has(entry.id)) return;
    loadedFull.add(entry.id);
    stage.classList.add("loading");
    ensureFullUrl(record, entry, { download: true })
      .then((url) => {
        if (closed) return;
        img.src = url;
        img.dataset.full = "1";
        stage.classList.remove("loading");
      })
      .catch(() => {
        loadedFull.delete(entry.id);
        stage.classList.remove("loading");
      });
  }

  function buildStages() {
    stages.length = 0;
    strip.replaceChildren();
    for (let i = 0; i < items.length; i++) {
      const entry = items[i];
      const stage = document.createElement("div");
      stage.className = "gallery-stage";
      const img = document.createElement("img");
      img.alt = entry.name || "Picture";
      img.draggable = false;
      const thumb = getThumbUrlSync(entry);
      if (thumb) img.src = thumb;
      else {
        ensureThumbUrl(entry, { download: true }).then((u) => {
          if (!closed && u && !img.src) img.src = u;
        });
      }
      stage.append(img);
      stages.push(stage);
      strip.append(stage);
    }
  }

  function updateNav() {
    if (items.length <= 1) {
      counter.textContent = "";
      prevBtn.hidden = true;
      nextBtn.hidden = true;
    } else {
      counter.textContent = currentIndex + 1 + " / " + items.length;
      prevBtn.hidden = currentIndex <= 0;
      nextBtn.hidden = currentIndex >= items.length - 1;
    }
  }

  /** @param {number} dir */
  function step(dir) {
    const nextIdx = Math.max(0, Math.min(items.length - 1, currentIndex + dir));
    if (nextIdx === currentIndex) return;
    strip.scrollTo({ left: nextIdx * strip.clientWidth, behavior: "smooth" });
  }

  /** @param {HTMLElement | undefined} stage @param {number} [rx] @param {number} [ry] */
  function toggleFill(stage, rx = 0.5, ry = 0.5) {
    if (!stage) return;
    const img = stage.querySelector("img");
    if (!img || !img.naturalWidth) return;
    pinchScale = 1;
    img.style.transform = "";
    if (stage.classList.contains("fill")) {
      stage.classList.remove("fill", "fill-w");
      return;
    }
    const narrower = img.naturalWidth / img.naturalHeight < stage.clientWidth / stage.clientHeight;
    stage.classList.toggle("fill-w", narrower);
    stage.classList.add("fill");
    stage.scrollLeft = rx * img.clientWidth - stage.clientWidth / 2;
    stage.scrollTop = ry * img.clientHeight - stage.clientHeight / 2;
  }

  // Double-tap zoom
  /** @type {{ t: number, x: number, y: number, rx: number, ry: number } | null} */
  let lastTap = null;
  // Pull-down to close (single touch while not zoomed)
  /** @type {{ y: number, stage: HTMLElement } | null} */
  let drag = null;
  // Two-finger pinch zoom
  /** @type {Map<number, { x: number, y: number }>} */
  const pointers = new Map();
  let pinchStartDist = 0;
  let pinchStartScale = 1;

  modal.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "touch") {
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2) {
        drag = null;
        const pts = [...pointers.values()];
        pinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        pinchStartScale = pinchScale;
        return;
      }
    }
    const stage = /** @type {HTMLElement | null} */ (
      event.target instanceof Element ? event.target.closest(".gallery-stage:not(.fill)") : null
    );
    if (!stage || event.pointerType !== "touch" || !event.isPrimary || pinchScale > 1.05) return;
    drag = { y: event.clientY, stage };
    stage.classList.add("dragging");
  });

  modal.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch" && pointers.has(event.pointerId)) {
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 2 && pinchStartDist > 0) {
        const pts = [...pointers.values()];
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        pinchScale = Math.max(1, Math.min(4, pinchStartScale * (dist / pinchStartDist)));
        const img = stages[currentIndex]?.querySelector("img");
        if (img) img.style.transform = pinchScale > 1.02 ? `scale(${pinchScale})` : "";
        return;
      }
    }
    if (!drag) return;
    const dy = Math.max(0, event.clientY - drag.y);
    drag.stage.style.transform = `translateY(${dy}px)`;
    modal.style.setProperty("--drag", String(Math.min(1, dy / DRAG_FADE_PX)));
  });

  /** @param {PointerEvent} event */
  const endPointer = (event) => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinchStartDist = 0;

    if (drag) {
      const { y, stage } = drag;
      drag = null;
      stage.classList.remove("dragging");
      if (event.type === "pointerup" && event.clientY - y > DRAG_CLOSE_PX) {
        close();
        return;
      }
      stage.style.transform = "";
      modal.style.removeProperty("--drag");
    }

    if (event.type !== "pointerup" || pointers.size > 0) return;
    const img =
      event.target instanceof Element ? event.target.closest(".gallery-stage > img") : null;
    if (!img) {
      lastTap = null;
      return;
    }
    const r = img.getBoundingClientRect();
    const tap = {
      t: event.timeStamp,
      x: event.clientX,
      y: event.clientY,
      rx: (event.clientX - r.left) / Math.max(1, r.width),
      ry: (event.clientY - r.top) / Math.max(1, r.height),
    };
    const isDouble =
      lastTap &&
      tap.t - lastTap.t < DOUBLE_TAP_MS &&
      Math.hypot(tap.x - lastTap.x, tap.y - lastTap.y) < DOUBLE_TAP_PX;
    lastTap = isDouble ? null : tap;
    if (isDouble && img.parentElement) toggleFill(img.parentElement, tap.rx, tap.ry);
  };
  modal.addEventListener("pointerup", endPointer);
  modal.addEventListener("pointercancel", endPointer);

  modal.addEventListener("contextmenu", (event) => {
    if (event.target instanceof Element && event.target.closest("img")) event.preventDefault();
  });

  prevBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    step(-1);
  });
  nextBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    step(1);
  });
  closeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    close();
  });

  saveBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const entry = items[currentIndex];
    if (entry) void onSave(entry);
  });

  copyBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const entry = items[currentIndex];
    const img = stages[currentIndex]?.querySelector("img") ?? null;
    if (!entry) return;
    copyPictureToClipboard(record, entry, img).then(
      () => showHint("Copied"),
      () => showHint("Could not copy")
    );
  });

  shareBtn?.addEventListener("click", async (e) => {
    e.stopPropagation();
    const entry = items[currentIndex];
    if (!entry) return;
    try {
      const bytes = await readPlainAttachmentBytes(record, entry, { download: true });
      const file = new File([bytes], entry.name, { type: entry.type || "image/jpeg" });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] });
      } else {
        await onSave(entry);
      }
    } catch (err) {
      if (err && /** @type {any} */ (err).name === "AbortError") return;
      showHint("Could not share");
    }
  });

  removeBtn?.addEventListener("click", async (e) => {
    e.stopPropagation();
    const entry = items[currentIndex];
    if (!entry || !onRemove) return;
    await onRemove(entry);
    items.splice(currentIndex, 1);
    if (items.length === 0) {
      close();
      return;
    }
    currentIndex = Math.min(currentIndex, items.length - 1);
    watcher.disconnect();
    buildStages();
    updateNav();
    strip.scrollLeft = currentIndex * strip.clientWidth;
    loadFullFor(currentIndex);
    for (const s of stages) watcher.observe(s);
  });

  modal.addEventListener("click", (event) => {
    if (
      event.target instanceof Element &&
      !event.target.closest("img, button, .gallery-topbar")
    ) {
      close();
    }
  });

  /** @param {KeyboardEvent} event */
  const onKey = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      step(1);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      step(-1);
    }
  };

  const watcher = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const idx = stages.indexOf(/** @type {HTMLElement} */ (entry.target));
        if (idx < 0) continue;
        if (entry.isIntersecting) {
          currentIndex = idx;
          pinchScale = 1;
          updateNav();
          loadFullFor(idx);
        } else {
          entry.target.classList.remove("fill", "fill-w");
          const img = entry.target.querySelector("img");
          if (img) img.style.transform = "";
        }
      }
    },
    { root: strip, threshold: 0.6 }
  );

  buildStages();
  updateNav();
  const prevActive = document.activeElement;
  document.body.append(modal);
  strip.scrollLeft = currentIndex * strip.clientWidth;
  loadFullFor(currentIndex);
  for (const s of stages) watcher.observe(s);

  window.addEventListener("keydown", onKey, true);
  const stopBack = watchBack(() => close());

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(hintTimer);
    window.removeEventListener("keydown", onKey, true);
    stopBack();
    watcher.disconnect();
    modal.remove();
    if (prevActive instanceof HTMLElement && prevActive.isConnected) {
      prevActive.focus({ preventScroll: true });
    }
    if (activeViewer?.close === close) activeViewer = null;
  }

  activeViewer = { close, noteId: record?.id || "" };
  return close;
}
