// @ts-check
// Top attachment gallery (#note-media), inline video playback, voice recording
// bar, tile context menu, capture-phase media paste, and browser drag-and-drop.
//
// Zero chrome on text-only notes: #note-media stays hidden and #editor-host has
// no `has-media` class unless the open note has attachments, a pending job, or
// an active voice recording.

import { openMenu } from "./menu.js";
import { canCopyImage, closeGallery, copyPictureToClipboard, openGallery } from "./gallery.js";
import { createVoicePlayer, destroyVoicePlayers, drawBars, stopVoicePlayback } from "./voice.js";
import { isRecorderSupported, MAX_VOICE_MS, MIN_VOICE_MS, startRecording } from "./recorder.js";
import { phoneMode } from "./shell.js";
import { canOpenDefault, canReveal, hasDisk } from "../model/capabilities.js";
import {
  classifyDropByName,
  extLabel,
  formatBytes,
  formatDuration,
  isPicture,
  isVideo,
  isVisual,
  isVoice,
  shouldAttachOnDrop,
} from "../files/crypto.js";
import { fitAcceptToDevice, prepareAttachmentFile } from "../files/prepare.js";
import {
  checkLocalAvailability,
  ensureFullUrl,
  ensureThumbUrl,
  fileEvents,
  getDownloadProgress,
  getKeepOriginal,
  getLocalArchiveAttachments,
  getSpaceAttachmentHandle,
  getThumbUrlSync,
  getUploadProgress,
  isLocallyAvailableSync,
  protectBlob,
  readPlainAttachmentBytes,
  storePreparedAttachment,
  unprotectBlob,
} from "../files/store.js";
import { openInDefaultApp, saveFilePicker, writeFileBytes } from "../storage/fsa.js";
import { reveal } from "../storage/native.js";

/** @typedef {import("../files/store.js").LocalAttachment} LocalAttachment */
/** @typedef {import("../storage/idb.js").BufferRecord} BufferRecord */

const LONG_PRESS_MS = 480;
const UNDO_TOAST_MS = 6000;

/**
 * Partition `count` visual tiles into rows of 2 and 3 columns so every row fills
 * the full gallery width without empty bottom cells (for example 5 -> [3, 2],
 * 7 -> [3, 2, 2], 8 -> [3, 3, 2], 10 -> [3, 3, 2, 2], 11 -> [3, 3, 3, 2]).
 * @param {number} count
 * @returns {number[]}
 */
function splitGalleryRows(count) {
  if (count <= 1) return [count];
  if (count % 3 === 0) return new Array(count / 3).fill(3);
  if (count % 3 === 2) return [...new Array((count - 2) / 3).fill(3), 2];
  return [...new Array((count - 4) / 3).fill(3), 2, 2];
}

/**
 * Mount `#note-media` inside `#editor-pane`, wire capture-phase media paste and
 * browser drag-and-drop, and return actions used by commands, menus, and phone sheet.
 *
 * @param {{
 *   store: ReturnType<import("../model/docs.js").createDocStore>,
 *   folders?: ReturnType<import("../model/folders.js").createFolderStore>,
 *   sync?: ReturnType<import("../sync/client.js").createSyncClient>,
 *   notice: (text: string, opts?: any) => void,
 * }} deps
 */
export function mountNoteMedia({ store, folders, sync, notice }) {
  const host = /** @type {HTMLElement} */ (document.getElementById("editor-host"));
  const pane = /** @type {HTMLElement} */ (document.getElementById("editor-pane"));
  const container = /** @type {HTMLElement} */ (document.getElementById("note-media"));

  /** Pending preparation jobs shown as calm inline tiles per note id. @type {Map<string, { tempId: string, name: string, progress: number | null }[]>} */
  const pendingJobs = new Map();
  /** Active voice recording session, if any. @type {{ noteId: string, job: ReturnType<typeof startRecording>, elapsedMs: number, levels: number[], barEl: HTMLElement | null } | null} */
  let recording = null;
  /** File ids currently playing inline <video> so re-renders preserve playback. @type {Set<string>} */
  const playingVideos = new Set();
  /** Live <video> DOM nodes keyed by file id so structural rebuilds never reset currentTime. @type {Map<string, HTMLVideoElement>} */
  const activeVideoEls = new Map();
  let renderQueued = false;
  let lastRenderSig = "";

  function clearActiveVideos() {
    for (const video of activeVideoEls.values()) {
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch {
        // Ignore teardown errors on detached media elements.
      }
    }
    activeVideoEls.clear();
    playingVideos.clear();
  }

  /** @param {string | null} id */
  function activeAttachments(id) {
    if (!id) return [];
    const record = store.get(id);
    if (!record) return [];
    if (record.files?.length) return /** @type {LocalAttachment[]} */ (record.files);
    return getLocalArchiveAttachments(id);
  }

  /** @param {BufferRecord | undefined} record */
  function isLocked(record) {
    if (!record) return true;
    if (store.isPinLocked(record.id)) return true;
    if (record.enc && !store.isUnlocked) return true;
    return false;
  }

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      render();
    });
  }

  /** Save one attachment to disk (native/FSA Save picker on desktop, download/share on phone). @param {BufferRecord | undefined} record @param {LocalAttachment} entry */
  async function saveAttachment(record, entry) {
    try {
      const bytes = await readPlainAttachmentBytes(record, entry, { download: true });
      const blob = new Blob([bytes], { type: entry.type || "application/octet-stream" });

      // On phone installed PWAs where Web Share supports files, offer native Share/Save.
      if (phoneMode() && typeof navigator.share === "function" && typeof navigator.canShare === "function") {
        const file = new File([blob], entry.name, { type: blob.type });
        if (navigator.canShare({ files: [file] })) {
          try {
            await navigator.share({ files: [file] });
            return;
          } catch (err) {
            if (err && /** @type {any} */ (err).name === "AbortError") return;
          }
        }
      }

      if (hasDisk) {
        try {
          const handle = await saveFilePicker(entry.name);
          await writeFileBytes(handle, bytes);
          notice("Saved " + entry.name);
          return;
        } catch (err) {
          if (err && /** @type {any} */ (err).name === "AbortError") return;
        }
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = entry.name || "attachment";
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) {
      console.log("[vrtti] save attachment failed:", err);
      notice("Could not save file");
    }
  }

  /** Remove one attachment and show a notice toast with an Undo button. @param {string} noteId @param {LocalAttachment} entry */
  async function removeWithUndo(noteId, entry) {
    if (entry.localOnly) return;
    stopVoicePlayback(entry.id);
    playingVideos.delete(entry.id);
    const liveVid = activeVideoEls.get(entry.id);
    if (liveVid) {
      try {
        liveVid.pause();
      } catch {
        // Ignore pause error.
      }
      activeVideoEls.delete(entry.id);
    }
    // Keep both blobs protected during the Undo window so startup/trash cleanup never reaps them.
    protectBlob(entry.id);
    if (entry.thumb) protectBlob(entry.thumb);
    const removed = await store.removeAttachment(noteId, entry.id);
    if (!removed) {
      unprotectBlob(entry.id);
      if (entry.thumb) unprotectBlob(entry.thumb);
      return;
    }
    let undone = false;
    const expire = setTimeout(() => {
      if (undone) return;
      unprotectBlob(entry.id);
      if (entry.thumb) unprotectBlob(entry.thumb);
      void store.pruneBlobs().catch(() => {});
    }, UNDO_TOAST_MS + 400);

    notice("Attachment removed", {
      durationMs: UNDO_TOAST_MS,
      action: {
        label: "Undo",
        run: () => {
          undone = true;
          clearTimeout(expire);
          unprotectBlob(entry.id);
          if (entry.thumb) unprotectBlob(entry.thumb);
          void store.restoreAttachment(noteId, removed.entry, removed.index);
        },
      },
    });
  }

  /**
   * Open the tile context menu (right-click on desktop, long-press or `⋯` on phone).
   * @param {HTMLElement} anchor
   * @param {BufferRecord | undefined} record
   * @param {LocalAttachment} entry
   * @param {{ left: number, top: number, bottom: number }} [at]
   */
  async function openTileMenu(anchor, record, entry, at) {
    const diskHandle = await getSpaceAttachmentHandle(record, entry);
    const isPlainDisk = Boolean(
      diskHandle && (entry.localHandle || (record?.file?.spaceManaged && !/\.age$/i.test(record.file.name)))
    );

    /** @type {import("./menu.js").MenuItem[]} */
    const items = [];
    if (isPlainDisk && canOpenDefault) {
      items.push({
        label: "Open in default app",
        act: () => void openInDefaultApp(diskHandle).catch(() => notice("Could not open file")),
      });
    }
    if (diskHandle && canReveal) {
      items.push({
        label: "Show in folder",
        act: () => void reveal(diskHandle).catch(() => notice("Could not open folder")),
      });
    }
    if (isPicture(entry) && canCopyImage()) {
      items.push({
        label: "Copy image",
        act: () =>
          copyPictureToClipboard(record, entry).then(
            () => notice("Image copied"),
            () => notice("Could not copy image")
          ),
      });
    }
    items.push({
      label: "Save as…",
      act: () => void saveAttachment(record, entry),
    });
    if (!entry.localOnly && record) {
      items.push({ separator: true });
      items.push({
        label: "Remove",
        danger: true,
        act: () => void removeWithUndo(record.id, entry),
      });
    }

    openMenu(anchor, items, at ? { at } : undefined);
  }

  /** Attach long-press (touch) and right-click (desktop) context menu listeners to a tile. @param {HTMLElement} el @param {BufferRecord | undefined} record @param {LocalAttachment} entry */
  function wireTileContext(el, record, entry) {
    el.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void openTileMenu(el, record, entry, {
        left: event.clientX,
        top: event.clientY,
        bottom: event.clientY,
      });
    });

    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let pressTimer;
    let startX = 0;
    let startY = 0;
    el.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "touch" || !event.isPrimary) return;
      startX = event.clientX;
      startY = event.clientY;
      clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        pressTimer = undefined;
        void openTileMenu(el, record, entry, {
          left: startX,
          top: startY,
          bottom: startY,
        });
      }, LONG_PRESS_MS);
    });
    const cancelPress = () => {
      clearTimeout(pressTimer);
      pressTimer = undefined;
    };
    el.addEventListener("pointermove", (event) => {
      if (pressTimer && Math.hypot(event.clientX - startX, event.clientY - startY) > 10) {
        cancelPress();
      }
    });
    el.addEventListener("pointerup", cancelPress);
    el.addEventListener("pointercancel", cancelPress);
  }

  /** Build the compact voice recording bar (top of #note-media on desktop, bottom thumb zone on phone). */
  function buildRecordingBar() {
    if (!recording) return null;
    const bar = document.createElement("div");
    bar.className = "voice-recorder-bar";

    const dot = document.createElement("span");
    dot.className = "rec-dot";
    dot.setAttribute("aria-hidden", "true");

    const time = document.createElement("span");
    time.className = "rec-time";
    time.textContent = formatDuration(recording.elapsedMs);

    const canvas = document.createElement("canvas");
    canvas.className = "rec-wave";
    canvas.setAttribute("aria-hidden", "true");

    const discardBtn = document.createElement("button");
    discardBtn.type = "button";
    discardBtn.className = "rec-btn discard";
    discardBtn.textContent = "Discard";
    discardBtn.addEventListener("click", () => {
      recording?.job.cancel();
    });

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "rec-btn save";
    saveBtn.textContent = "Save";
    saveBtn.addEventListener("click", () => {
      recording?.job.stop();
    });

    bar.append(dot, time, canvas, discardBtn, saveBtn);
    recording.barEl = bar;
    requestAnimationFrame(() => updateRecordingBar());
    return bar;
  }

  function updateRecordingBar() {
    if (!recording?.barEl) return;
    const time = recording.barEl.querySelector(".rec-time");
    if (time) time.textContent = formatDuration(recording.elapsedMs);
    const canvas = /** @type {HTMLCanvasElement | null} */ (recording.barEl.querySelector(".rec-wave"));
    if (canvas) {
      const slice = recording.levels.slice(-48);
      const padded =
        slice.length < 48 ? [...new Array(48 - slice.length).fill(0.08), ...slice] : slice;
      drawBars(canvas, padded, 1);
    }
  }

  /** Render one visual tile (picture or video) in the Yap photo/video grid. */
  function renderVisualTile(record, entry, pictures, isSingle) {
    const tile = document.createElement("div");
    tile.className = isSingle ? "media-tile single" : "media-tile";
    tile.dataset.fileId = entry.id;
    if (isSingle && entry.w && entry.h) {
      tile.style.setProperty("--w", String(entry.w));
      tile.style.setProperty("--h", String(entry.h));
      tile.classList.add("sized");
    }

    const thumbUrl = getThumbUrlSync(entry);
    if (isVideo(entry) && playingVideos.has(entry.id)) {
      let video = activeVideoEls.get(entry.id);
      if (!video) {
        video = document.createElement("video");
        video.className = "media-video-player";
        video.controls = true;
        video.playsInline = true;
        if (thumbUrl) video.poster = thumbUrl;
        activeVideoEls.set(entry.id, video);
        void ensureFullUrl(record, entry, { download: true })
          .then((url) => {
            if (activeVideoEls.get(entry.id) !== video) return;
            video.src = url;
            video.play().catch(() => {});
          })
          .catch(() => {
            playingVideos.delete(entry.id);
            activeVideoEls.delete(entry.id);
            notice("Could not load video");
            scheduleRender();
          });
      }
      tile.append(video);
      wireTileContext(tile, record, entry);
      return tile;
    }

    const img = document.createElement("img");
    img.className = "media-tile-img";
    img.alt = entry.name || (isVideo(entry) ? "Video" : "Picture");
    img.draggable = false;
    if (thumbUrl) {
      img.src = thumbUrl;
    } else {
      void ensureThumbUrl(entry, { download: true }).then((u) => {
        if (u && img.isConnected) img.src = u;
      });
    }
    tile.append(img);

    if (isVideo(entry)) {
      const playBadge = document.createElement("span");
      playBadge.className = "media-play-badge";
      playBadge.setAttribute("aria-hidden", "true");
      playBadge.textContent = "▶";
      tile.append(playBadge);
      if (entry.ms) {
        const dur = document.createElement("span");
        dur.className = "media-dur-badge";
        dur.textContent = formatDuration(entry.ms);
        tile.append(dur);
      }
    }

    // Inline progress or tap-to-download pill
    const up = getUploadProgress(entry.id);
    const down = getDownloadProgress(entry.id);
    if (up !== undefined && up < 1) {
      const prog = document.createElement("span");
      prog.className = "media-progress-pill";
      prog.textContent = "↑ " + Math.round(up * 100) + "%";
      tile.append(prog);
    } else if (down !== undefined && down < 1) {
      const prog = document.createElement("span");
      prog.className = "media-progress-pill";
      prog.textContent = "↓ " + Math.round(down * 100) + "%";
      tile.append(prog);
    } else if (!entry.localOnly && !isLocallyAvailableSync(entry.id)) {
      const pill = document.createElement("span");
      pill.className = "media-dl-pill";
      pill.textContent = "↓ " + formatBytes(entry.size);
      tile.append(pill);
      void checkLocalAvailability(record, entry).then((hasLocal) => {
        if (hasLocal && pill.isConnected) pill.remove();
      });
    }

    // Subtle `⋯` button on phone (and hover on desktop) for tile actions
    const more = document.createElement("button");
    more.type = "button";
    more.className = "media-tile-more";
    more.title = "Attachment actions";
    more.setAttribute("aria-label", "Attachment actions");
    more.setAttribute("aria-haspopup", "menu");
    more.textContent = "⋯";
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      void openTileMenu(more, record, entry);
    });
    tile.append(more);

    tile.addEventListener("click", () => {
      if (isVideo(entry)) {
        playingVideos.add(entry.id);
        scheduleRender();
        return;
      }
      const picIndex = pictures.findIndex((p) => p.id === entry.id);
      openGallery({
        record,
        pictures,
        startIndex: Math.max(0, picIndex),
        canRemove: !entry.localOnly,
        onSave: (item) => saveAttachment(record, item),
        onRemove: record && !entry.localOnly ? (item) => removeWithUndo(record.id, item) : undefined,
      });
    });

    wireTileContext(tile, record, entry);
    return tile;
  }

  /** Render one compact row for a general file (PDF, ZIP, etc.). */
  function renderFileRow(record, entry) {
    const row = document.createElement("div");
    row.className = "media-file-row";
    row.dataset.fileId = entry.id;

    const mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "media-file-main";

    const badge = document.createElement("span");
    badge.className = "media-ext-badge";
    badge.textContent = extLabel(entry.name);

    const name = document.createElement("span");
    name.className = "media-file-name";
    name.textContent = entry.name;

    const meta = document.createElement("span");
    meta.className = "media-file-size";
    const up = getUploadProgress(entry.id);
    const down = getDownloadProgress(entry.id);
    if (up !== undefined && up < 1) {
      meta.textContent = "↑ " + Math.round(up * 100) + "%";
    } else if (down !== undefined && down < 1) {
      meta.textContent = "↓ " + Math.round(down * 100) + "%";
    } else if (!entry.localOnly && !isLocallyAvailableSync(entry.id)) {
      meta.textContent = "↓ " + formatBytes(entry.size);
      void checkLocalAvailability(record, entry).then((hasLocal) => {
        if (hasLocal && meta.isConnected) meta.textContent = formatBytes(entry.size);
      });
    } else {
      meta.textContent = formatBytes(entry.size);
    }

    mainBtn.append(badge, name, meta);
    mainBtn.addEventListener("click", async () => {
      // On desktop space folders (plain file) or local archives, clicking opens in default app if supported.
      if (canOpenDefault) {
        const diskHandle = await getSpaceAttachmentHandle(record, entry);
        const isPlainDisk = Boolean(
          diskHandle && (entry.localHandle || (record?.file?.spaceManaged && !/\.age$/i.test(record.file.name)))
        );
        if (isPlainDisk) {
          await openInDefaultApp(diskHandle).catch(() => saveAttachment(record, entry));
          return;
        }
      }
      await saveAttachment(record, entry);
    });

    const more = document.createElement("button");
    more.type = "button";
    more.className = "media-file-more";
    more.title = "Attachment actions";
    more.setAttribute("aria-label", "Attachment actions");
    more.setAttribute("aria-haspopup", "menu");
    more.textContent = "⋯";
    more.addEventListener("click", (event) => {
      event.stopPropagation();
      void openTileMenu(more, record, entry);
    });

    row.append(mainBtn, more);
    wireTileContext(row, record, entry);
    return row;
  }

  /**
   * Compute a structural signature for `#note-media` so unrelated store `"change"`
   * events (such as edits or sync updates on other notes) never rebuild the DOM.
   */
  function computeRenderSig() {
    const id = store.activeId ?? "";
    const record = id ? store.get(id) : undefined;
    const locked = isLocked(record);
    const files = locked ? [] : activeAttachments(id);
    const pending = id && !locked ? (pendingJobs.get(id) ?? []) : [];
    const showRec = Boolean(recording && (!id || recording.noteId === id));
    return [
      id,
      locked ? "1" : "0",
      showRec ? "R" : "",
      files.map((f) => `${f.id}:${f.name}:${f.size}:${playingVideos.has(f.id) ? 1 : 0}`).join(","),
      pending.map((p) => p.tempId).join(","),
    ].join("|");
  }

  /** Update upload/download progress pill or file-size label in place without rebuilding `#note-media`. @param {string | undefined} fileId */
  function updateProgressInPlace(fileId) {
    if (!fileId) return;
    const el = container.querySelector(`[data-file-id="${CSS.escape(fileId)}"]`);
    if (!(el instanceof HTMLElement)) return;
    const up = getUploadProgress(fileId);
    const down = getDownloadProgress(fileId);

    if (el.classList.contains("media-tile")) {
      let prog = el.querySelector(".media-progress-pill");
      if (up !== undefined && up < 1) {
        el.querySelector(".media-dl-pill")?.remove();
        if (!prog) {
          prog = document.createElement("span");
          prog.className = "media-progress-pill";
          el.append(prog);
        }
        prog.textContent = "↑ " + Math.round(up * 100) + "%";
      } else if (down !== undefined && down < 1) {
        el.querySelector(".media-dl-pill")?.remove();
        if (!prog) {
          prog = document.createElement("span");
          prog.className = "media-progress-pill";
          el.append(prog);
        }
        prog.textContent = "↓ " + Math.round(down * 100) + "%";
      } else {
        prog?.remove();
      }
      return;
    }

    if (el.classList.contains("media-file-row")) {
      const meta = el.querySelector(".media-file-size");
      if (!meta) return;
      if (up !== undefined && up < 1) {
        meta.textContent = "↑ " + Math.round(up * 100) + "%";
      } else if (down !== undefined && down < 1) {
        meta.textContent = "↓ " + Math.round(down * 100) + "%";
      } else {
        const entry = activeAttachments(store.activeId).find((f) => f.id === fileId);
        if (entry) {
          meta.textContent =
            !entry.localOnly && !isLocallyAvailableSync(entry.id)
              ? "↓ " + formatBytes(entry.size)
              : formatBytes(entry.size);
        }
      }
    }
  }

  /** Update a tile thumbnail or downloaded state in place when a blob lands. @param {string | undefined} blobId */
  function updateBlobInPlace(blobId) {
    // Also re-render when `blobId === store.activeId`: loadLocalArchiveAttachments
    // emits `{ id: bufferId }` after scanning a local archive sibling folder.
    if (!blobId || blobId === store.activeId) {
      scheduleRender();
      return;
    }
    const id = store.activeId;
    const files = activeAttachments(id);
    const entry = files.find((f) => f.id === blobId || f.thumb === blobId);
    if (!entry) return;
    const el = container.querySelector(`[data-file-id="${CSS.escape(entry.id)}"]`);
    if (!(el instanceof HTMLElement)) {
      scheduleRender();
      return;
    }
    if (el.classList.contains("media-tile")) {
      const img = el.querySelector(".media-tile-img");
      if (img instanceof HTMLImageElement && (!img.src || entry.thumb === blobId)) {
        const url = getThumbUrlSync(entry);
        if (url) img.src = url;
      }
      if (entry.id === blobId && isLocallyAvailableSync(entry.id)) {
        el.querySelector(".media-dl-pill")?.remove();
        el.querySelector(".media-progress-pill")?.remove();
      }
    } else if (el.classList.contains("media-file-row") && entry.id === blobId) {
      updateProgressInPlace(entry.id);
    }
  }

  /** Update one pending preparation row's percent label in place. @param {{ tempId: string, progress: number | null }} job */
  function updatePendingProgressInPlace(job) {
    const pct = container.querySelector(`.media-pending-pct[data-temp-id="${CSS.escape(job.tempId)}"]`);
    if (pct) {
      pct.textContent =
        job.progress !== null ? "Preparing " + Math.round(job.progress * 100) + "%…" : "Preparing…";
    }
  }

  function render() {
    const id = store.activeId;
    const record = id ? store.get(id) : undefined;
    const locked = isLocked(record);
    const files = locked ? [] : activeAttachments(id);
    const pending = id && !locked ? (pendingJobs.get(id) ?? []) : [];
    const showRec = Boolean(recording && (!id || recording.noteId === id));
    lastRenderSig = computeRenderSig();

    // Release active <video> elements whose attachment left this note.
    const liveIds = new Set(files.map((f) => f.id));
    for (const [vidId, vidEl] of activeVideoEls) {
      if (!liveIds.has(vidId)) {
        try {
          vidEl.pause();
        } catch {
          // Ignore pause error.
        }
        activeVideoEls.delete(vidId);
        playingVideos.delete(vidId);
      }
    }

    const hasAnything = files.length > 0 || pending.length > 0 || showRec;
    container.hidden = !hasAnything;
    host.classList.toggle("has-media", hasAnything);
    destroyVoicePlayers(container);
    if (!hasAnything) {
      container.replaceChildren();
      return;
    }

    const frag = document.createDocumentFragment();

    // Recording bar (top of #note-media on desktop, docked at thumb zone on phone via CSS).
    if (showRec) {
      const recBar = buildRecordingBar();
      if (recBar) frag.append(recBar);
    }

    // 1. Voice memos
    const voices = files.filter(isVoice);
    if (voices.length > 0) {
      const voiceGroup = document.createElement("div");
      voiceGroup.className = "media-voice-list";
      for (const v of voices) {
        voiceGroup.append(
          createVoicePlayer({
            entry: v,
            record,
            onMenu: (anchor, item) => void openTileMenu(anchor, record, item),
          })
        );
      }
      frag.append(voiceGroup);
    }

    // 2. Pictures and videos (Yap row splitting: 1 keeps aspect <= 350px;
    //    2+ partition into 2-col and 3-col rows on a 6-col grid so every row
    //    fills the gallery width with zero empty bottom cells).
    const visuals = files.filter(isVisual);
    const pictures = visuals.filter(isPicture);
    if (visuals.length > 0) {
      const grid = document.createElement("div");
      if (visuals.length === 1) {
        grid.className = "media-grid media-grid-1";
        grid.append(renderVisualTile(record, visuals[0], pictures, true));
      } else {
        grid.className = "media-grid media-grid-6";
        const rows = splitGalleryRows(visuals.length);
        let cursor = 0;
        for (const rowCols of rows) {
          const spanClass = rowCols === 2 ? "span-3" : "span-2";
          for (let i = 0; i < rowCols && cursor < visuals.length; i++, cursor++) {
            const tile = renderVisualTile(record, visuals[cursor], pictures, false);
            tile.classList.add(spanClass);
            grid.append(tile);
          }
        }
      }
      frag.append(grid);
    }

    // 3. Other files
    const others = files.filter((f) => !isVoice(f) && !isVisual(f));
    if (others.length > 0) {
      const list = document.createElement("div");
      list.className = "media-file-list";
      for (const f of others) {
        list.append(renderFileRow(record, f));
      }
      frag.append(list);
    }

    // Calm pending compression/preparation items
    if (pending.length > 0) {
      const pList = document.createElement("div");
      pList.className = "media-pending-list";
      for (const job of pending) {
        const row = document.createElement("div");
        row.className = "media-pending-row";
        const label = document.createElement("span");
        label.className = "media-pending-name";
        label.textContent = job.name;
        const pct = document.createElement("span");
        pct.className = "media-pending-pct";
        pct.dataset.tempId = job.tempId;
        pct.textContent =
          job.progress !== null ? "Preparing " + Math.round(job.progress * 100) + "%…" : "Preparing…";
        row.append(label, pct);
        pList.append(row);
      }
      frag.append(pList);
    }

    container.replaceChildren(frag);
  }

  /**
   * Prepare, encrypt, and attach one or more Files to `targetId` (or active note).
   * Runs asynchronously without blocking the editor.
   * @param {FileList | File[]} fileList
   * @param {string} [targetId]
   */
  async function attachFiles(fileList, targetId) {
    const list = [...fileList].filter(Boolean);
    if (!list.length) return;
    let noteId = targetId || store.activeId;
    if (!noteId) {
      const created = await store.create();
      noteId = created.id;
    }
    const record = store.get(noteId);
    if (!record) return;
    if (isLocked(record)) {
      notice("Unlock this note before attaching files");
      return;
    }

    // Warn when attaching to a synced note against an older server without `files: true`.
    if (record.sync && sync?.isConfigured) {
      const supported = await sync.checkFilesSupport();
      if (supported === false) {
        notice("Sync server needs an update to sync attachments");
      }
    }

    const keepOriginal = getKeepOriginal();
    let jobs = pendingJobs.get(noteId);
    if (!jobs) {
      jobs = [];
      pendingJobs.set(noteId, jobs);
    }

    const queued = list.map((file) => {
      const entry = { tempId: crypto.randomUUID(), name: file.name || "attachment", progress: null };
      jobs.push(entry);
      return { file, entry };
    });
    scheduleRender();

    /** @type {import("../storage/idb.js").AttachmentMeta[]} */
    const added = [];
    for (const { file, entry } of queued) {
      try {
        const prepared = await prepareAttachmentFile(file, {
          keepOriginal,
          onProgress: (p) => {
            entry.progress = p;
            if (store.activeId === noteId) updatePendingProgressInPlace(entry);
          },
        });
        const meta = await storePreparedAttachment(prepared);
        added.push(meta);
        await store.addAttachments(noteId, [meta]);
      } catch (err) {
        console.log("[vrtti] attach file failed:", file.name, err);
        notice(err instanceof Error ? err.message : "Could not attach " + file.name);
      } finally {
        const arr = pendingJobs.get(noteId);
        if (arr) {
          const idx = arr.indexOf(entry);
          if (idx >= 0) arr.splice(idx, 1);
          if (arr.length === 0) pendingJobs.delete(noteId);
        }
        scheduleRender();
      }
    }

    if (added.length > 0 && record.sync && sync?.isConfigured) {
      void sync.syncNow();
    }
  }

  /**
   * Open a transient hidden `<input type="file">` picker and attach selected files.
   * @param {{ accept?: string, capture?: string, multiple?: boolean, targetId?: string }} [opts]
   */
  function pickFiles({ accept, capture, multiple = true, targetId } = {}) {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = multiple;
    if (accept) {
      input.accept = accept;
      if (accept.includes("image/") || accept.includes("video/")) {
        fitAcceptToDevice(input);
      }
    }
    if (capture) input.setAttribute("capture", capture);
    input.style.display = "none";
    document.body.append(input);
    input.addEventListener(
      "change",
      () => {
        const files = input.files ? [...input.files] : [];
        input.remove();
        if (files.length > 0) void attachFiles(files, targetId);
      },
      { once: true }
    );
    input.addEventListener("cancel", () => input.remove(), { once: true });
    input.click();
  }

  /**
   * Start voice memo recording for `targetId` (or active note). Must be invoked
   * from a user gesture so Safari allows `AudioContext` creation.
   * @param {string} [targetId]
   */
  function startVoiceMemo(targetId) {
    if (recording) {
      recording.job.stop();
      return;
    }
    if (!isRecorderSupported()) {
      notice("Voice recording is not supported here");
      return;
    }
    const noteId = targetId || store.activeId;
    if (!noteId) return;
    const record = store.get(noteId);
    if (record && isLocked(record)) {
      notice("Unlock this note before recording");
      return;
    }
    stopVoicePlayback();

    const session = {
      noteId,
      elapsedMs: 0,
      /** @type {number[]} */
      levels: [],
      /** @type {HTMLElement | null} */
      barEl: null,
      job: /** @type {any} */ (null),
    };
    session.job = startRecording({
      maxMs: MAX_VOICE_MS,
      onLevel: (levels) => {
        session.levels = levels;
        updateRecordingBar();
      },
      onTick: (elapsedMs) => {
        session.elapsedMs = elapsedMs;
        updateRecordingBar();
      },
    });
    recording = session;
    scheduleRender();

    session.job.ready.catch((err) => {
      console.log("[vrtti] microphone failed:", err);
      if (recording === session) {
        recording = null;
        scheduleRender();
      }
      notice("Microphone permission denied");
    });

    session.job.done.then(async (result) => {
      if (recording === session) {
        recording = null;
        scheduleRender();
      }
      if (!result) return;
      if (result.durationMs < MIN_VOICE_MS) {
        notice("Too short");
        return;
      }
      try {
        const mime = result.mimeType || result.blob.type || "audio/webm";
        const ext = mime.includes("mp4") ? ".m4a" : mime.includes("ogg") ? ".ogg" : ".webm";
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const name = "voice-" + stamp + ext;
        const plainBytes = new Uint8Array(await result.blob.arrayBuffer());
        const meta = await storePreparedAttachment({
          plainBytes,
          name,
          type: mime.split(";")[0],
          ms: result.durationMs,
          peaks: result.peaks,
        });
        await store.addAttachments(noteId, [meta]);
        const targetRec = store.get(noteId);
        if (targetRec?.sync && sync?.isConfigured) void sync.syncNow();
      } catch (err) {
        console.log("[vrtti] saving voice memo failed:", err);
        notice("Could not save voice memo");
      }
    });
  }

  /** Read media from the async Clipboard API (used by the phone bottom sheet "Paste media" row). */
  async function pasteFromClipboard(targetId) {
    if (typeof navigator.clipboard?.read !== "function") {
      notice("Long-press inside the note and tap Paste");
      return;
    }
    try {
      const items = await navigator.clipboard.read();
      /** @type {File[]} */
      const files = [];
      for (const item of items) {
        const mediaType = item.types.find(
          (t) => (t.startsWith("image/") || t.startsWith("video/") || t.startsWith("audio/")) && t !== "image/svg+xml"
        );
        if (!mediaType) continue;
        const blob = await item.getType(mediaType);
        const ext = mediaType.split("/")[1]?.replace("jpeg", "jpg") || "bin";
        files.push(new File([blob], "pasted-" + Date.now() + "." + ext, { type: mediaType }));
      }
      if (files.length === 0) {
        notice("No media on clipboard");
        return;
      }
      await attachFiles(files, targetId);
    } catch {
      notice("Long-press inside the note and tap Paste");
    }
  }

  // ---- Capture-phase media paste (Phone and Desktop) -----------------------
  // Runs BEFORE CodeMirror's paste handler so images, videos, audio, and
  // binary files attach straight to the open note while plain text paste
  // passes untouched into CodeMirror.
  host.addEventListener(
    "paste",
    (event) => {
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof Element && target.closest("#settings-panel"))
      ) {
        return;
      }
      const cd = event.clipboardData;
      if (!cd) return;
      const types = [...(cd.types || [])];
      // Spreadsheets and word processors (Excel, Calc, Word, Google Docs) place
      // a bitmap preview on the clipboard alongside copied text; let CodeMirror
      // paste plain text when both text/plain and rich text are present.
      if (
        types.includes("text/plain") &&
        (types.includes("text/html") || types.includes("text/rtf"))
      ) {
        return;
      }
      /** @type {File[]} */
      const files = [];
      if (cd.items && cd.items.length > 0) {
        for (const item of cd.items) {
          if (item.kind !== "file") continue;
          const file = item.getAsFile();
          if (file && file.size > 0) files.push(file);
        }
      } else if (cd.files && cd.files.length > 0) {
        for (const file of cd.files) {
          if (file.size > 0) files.push(file);
        }
      }
      // Only intercept if clipboard carries actual media or non-text files.
      const attachable = files.filter((f) => shouldAttachOnDrop(f.name || "pasted", f.type || ""));
      if (attachable.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      void attachFiles(attachable);
    },
    true
  );

  // ---- Browser drag-and-drop onto the open note ----------------------------
  host.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types.includes("Files")) {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    }
  });
  host.addEventListener("drop", async (event) => {
    const dt = event.dataTransfer;
    if (!dt) return;
    // Capture DataTransferItems and FileSystemHandle promises synchronously
    // before the first await, because browsers clear dt.items after the event turn.
    /** @type {{ file: File | null, handlePromise: Promise<any> | null }[]} */
    const entries = [];
    if (dt.items && dt.items.length > 0) {
      for (const item of dt.items) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        const handlePromise =
          typeof item.getAsFileSystemHandle === "function"
            ? item.getAsFileSystemHandle().catch(() => null)
            : null;
        if (file || handlePromise) entries.push({ file, handlePromise });
      }
    } else if (dt.files && dt.files.length > 0) {
      for (const file of dt.files) {
        entries.push({ file, handlePromise: null });
      }
    }
    if (entries.length === 0) return;
    event.preventDefault();
    event.stopPropagation();

    /** @type {File[]} */
    const toAttach = [];
    for (const entry of entries) {
      const handle = entry.handlePromise ? await entry.handlePromise : null;
      if (handle?.kind === "directory") {
        if (folders) await folders.addFolder(handle);
        continue;
      }
      const file =
        entry.file ?? (handle?.kind === "file" ? await handle.getFile().catch(() => null) : null);
      if (!file) continue;
      let attach = classifyDropByName(file.name, file.type);
      if (attach === null) {
        const sample = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
        attach = shouldAttachOnDrop(file.name, file.type, sample);
      }
      if (attach) {
        toAttach.push(file);
      } else if (handle?.kind === "file") {
        // Real FileSystemFileHandle: links to disk and streams via large-files above threshold.
        await store.createFromFile(handle);
      } else {
        // No FSA handle (for example Firefox/Safari): stream via large-files above threshold.
        await store.createFromBlob(file);
      }
    }
    if (toAttach.length > 0) {
      await attachFiles(toAttach);
    }
  });

  // ---- Store & file-store subscriptions ------------------------------------
  store.events.addEventListener("active", () => {
    clearActiveVideos();
    pane.scrollTop = 0;
    closeGallery();
    scheduleRender();
  });
  store.events.addEventListener("files", (event) => {
    const id = /** @type {CustomEvent} */ (event).detail?.id;
    if (!id || id === store.activeId) scheduleRender();
  });
  store.events.addEventListener("lock", () => {
    stopVoicePlayback();
    clearActiveVideos();
    closeGallery();
    scheduleRender();
  });
  store.events.addEventListener("unlock", scheduleRender);
  store.events.addEventListener("change", () => {
    if (computeRenderSig() !== lastRenderSig) scheduleRender();
  });
  fileEvents.addEventListener("blob", (event) => {
    updateBlobInPlace(/** @type {CustomEvent} */ (event).detail?.id);
  });
  fileEvents.addEventListener("progress", (event) => {
    updateProgressInPlace(/** @type {CustomEvent} */ (event).detail?.id);
  });

  render();

  return {
    attachFiles,
    pickFiles,
    startVoiceMemo,
    pasteFromClipboard,
    render,
  };
}
