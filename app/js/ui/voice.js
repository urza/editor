// @ts-check
// Voice memo pill player and 48-bar waveform renderer, ported from urza/yap.
// One shared <audio> element plays every voice memo across the page so starting
// a second memo pauses the first. Playback speed is shared per device.

import { formatDuration } from "../files/crypto.js";
import { ensureFullUrl } from "../files/store.js";

const SPEEDS = [1, 1.5, 2];
const FLAT = new Array(48).fill(0.25);
const SPEED_KEY = "vrtti.voiceSpeed";

let speed = Number(readSpeed());
if (!SPEEDS.includes(speed)) speed = 1;

function readSpeed() {
  try {
    return localStorage.getItem(SPEED_KEY);
  } catch {
    return null;
  }
}

const audio = new Audio();
/** @type {{ key: string, view: any, seek: number } | null} */
let current = null;
let frame = 0;
/** Disconnector per mounted voice pill so gallery rebuilds never leak ResizeObservers. @type {WeakMap<HTMLElement, () => void>} */
const pillCleanups = new WeakMap();

/**
 * Disconnect ResizeObservers for every voice pill inside `root` before tearing
 * down or replacing its children.
 * @param {ParentNode} root
 */
export function destroyVoicePlayers(root) {
  for (const el of root.querySelectorAll(".voice-pill")) {
    const cleanup = pillCleanups.get(/** @type {HTMLElement} */ (el));
    if (cleanup) {
      cleanup();
      pillCleanups.delete(/** @type {HTMLElement} */ (el));
    }
  }
}

/**
 * Draw 48 rounded vertical waveform bars onto a canvas.
 * @param {HTMLCanvasElement} canvas
 * @param {number[]} levels  Values in 0..1 from left to right.
 * @param {number} [played]  Fraction played in 0..1.
 */
export function drawBars(canvas, levels, played = 0) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  const cw = Math.round(w * dpr);
  const ch = Math.round(h * dpr);
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const n = levels.length;
  if (!n) return;
  const style = getComputedStyle(canvas);
  const idle = style.getPropertyValue("--voice-bar").trim() || "#647382";
  const done = style.getPropertyValue("--voice-bar-played").trim() || "#F9AE58";
  const gap = 2;
  const bar = Math.max(1, (w - gap * (n - 1)) / n);
  const edge = played * w;
  for (let i = 0; i < n; i++) {
    const x = i * (bar + gap);
    const bh = Math.max(2, levels[i] * h);
    ctx.fillStyle = x + bar / 2 <= edge ? done : idle;
    if (typeof ctx.roundRect === "function") {
      ctx.beginPath();
      ctx.roundRect(x, (h - bh) / 2, bar, bh, bar / 2);
      ctx.fill();
    } else {
      ctx.fillRect(x, (h - bh) / 2, bar, bh);
    }
  }
}

/** @param {any} view */
function totalSeconds(view) {
  if (current?.key === view.key && Number.isFinite(audio.duration) && audio.duration > 0) {
    return audio.duration;
  }
  return (view.entry.ms || 0) / 1000;
}

/** @param {any} view */
function draw(view) {
  const mine = current?.key === view.key;
  const at = mine ? audio.currentTime : 0;
  const dur = totalSeconds(view);
  drawBars(view.bars, view.levels, dur > 0 ? Math.min(1, at / dur) : 0);
  view.time.textContent = formatDuration(mine && at > 0 ? at * 1000 : view.entry.ms || 0);
  view.node.classList.toggle("playing", mine && !audio.paused && !audio.ended);
}

/**
 * Start playing a voice memo at `at` seconds, decrypting/downloading on demand.
 * @param {any} view @param {number} at
 */
async function start(view, at) {
  const previous = current?.view;
  const reqKey = view.key;
  current = { key: reqKey, view, seek: at };
  if (previous && previous !== view) draw(previous);
  view.node.classList.add("loading");
  try {
    const src = await ensureFullUrl(view.record, view.entry, { download: true });
    if (current?.key !== reqKey) return;
    audio.src = src;
    audio.defaultPlaybackRate = audio.playbackRate = speed;
    await audio.play();
  } catch (err) {
    console.log("[vrtti] voice playback failed:", err);
    if (current?.key === reqKey) {
      current = null;
      draw(view);
    }
  } finally {
    view.node.classList.remove("loading");
  }
}

audio.addEventListener("loadedmetadata", () => {
  if (current && current.seek > 0) {
    try {
      audio.currentTime = current.seek;
    } catch {
      // Ignore unseekable stream errors.
    }
    current.seek = 0;
  }
});

const tick = () => {
  if (current) draw(current.view);
};
const loop = () => {
  tick();
  if (!audio.paused && !audio.ended) frame = requestAnimationFrame(loop);
};
audio.addEventListener("play", () => {
  cancelAnimationFrame(frame);
  loop();
});
audio.addEventListener("pause", tick);
audio.addEventListener("ended", () => {
  const view = current?.view;
  current = null;
  audio.removeAttribute("src");
  if (view) draw(view);
});
audio.addEventListener("error", () => {
  const view = current?.view;
  current = null;
  if (view) draw(view);
});

/** Stop playback if a voice memo is removed or its note locks. @param {string} [onlyKey] */
export function stopVoicePlayback(onlyKey) {
  if (!current) return;
  if (onlyKey && current.key !== onlyKey) return;
  const view = current.view;
  current = null;
  audio.pause();
  audio.removeAttribute("src");
  if (view) draw(view);
}

/** @param {string} pathD */
function makeSvgIcon(pathD) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", pathD);
  svg.append(p);
  return svg;
}

/**
 * Render one voice memo pill player.
 * @param {{
 *   entry: import("../files/store.js").LocalAttachment,
 *   record: import("../storage/idb.js").BufferRecord | undefined,
 *   onMenu: (anchor: HTMLElement, entry: import("../files/store.js").LocalAttachment) => void,
 * }} opts
 * @returns {HTMLElement}
 */
export function createVoicePlayer({ entry, record, onMenu }) {
  const key = entry.id;
  const levels =
    typeof entry.peaks === "string" && entry.peaks.length > 0
      ? [...entry.peaks].map((c) => Math.max(0.08, parseInt(c, 36) / 35))
      : FLAT;

  const node = document.createElement("div");
  node.className = "voice-pill";
  node.dataset.fileId = entry.id;

  const play = document.createElement("button");
  play.type = "button";
  play.className = "voice-play";
  play.title = "Play voice memo";
  play.setAttribute("aria-label", "Play voice memo");
  const playSpan = document.createElement("span");
  playSpan.className = "play-icon";
  playSpan.append(makeSvgIcon("M5 3.2l8 4.8-8 4.8z"));
  const pauseSpan = document.createElement("span");
  pauseSpan.className = "pause-icon";
  pauseSpan.append(makeSvgIcon("M4.5 3.5h2.5v9H4.5zM9 3.5h2.5v9H9z"));
  play.append(playSpan, pauseSpan);

  const bars = document.createElement("canvas");
  bars.className = "voice-bars";
  bars.setAttribute("aria-hidden", "true");

  const time = document.createElement("span");
  time.className = "voice-time";
  time.textContent = formatDuration(entry.ms || 0);

  const speedBtn = document.createElement("button");
  speedBtn.type = "button";
  speedBtn.className = "voice-speed";
  speedBtn.title = "Playback speed";
  speedBtn.textContent = speed + "×";

  const moreBtn = document.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "voice-more";
  moreBtn.title = "Attachment actions";
  moreBtn.setAttribute("aria-label", "Attachment actions");
  moreBtn.setAttribute("aria-haspopup", "menu");
  moreBtn.textContent = "⋯";

  node.append(play, bars, time, speedBtn, moreBtn);
  const view = { key, entry, record, levels, node, bars, time };
  if (current?.key === key) current.view = view;

  play.addEventListener("click", (event) => {
    event.stopPropagation();
    if (current?.key !== key) {
      void start(view, 0);
      return;
    }
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  });

  bars.addEventListener("click", (event) => {
    event.stopPropagation();
    const r = bars.getBoundingClientRect();
    const ratio = r.width > 0 ? Math.min(1, Math.max(0, (event.clientX - r.left) / r.width)) : 0;
    const dur = totalSeconds(view);
    const at = ratio * dur;
    if (current?.key === key && audio.src) {
      try {
        audio.currentTime = at;
      } catch {
        // Ignore seek before metadata.
      }
      draw(view);
    } else {
      void start(view, at);
    }
  });

  speedBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
    try {
      localStorage.setItem(SPEED_KEY, String(speed));
    } catch {
      // Ignore storage error.
    }
    audio.defaultPlaybackRate = audio.playbackRate = speed;
    for (const b of document.querySelectorAll(".voice-speed")) {
      b.textContent = speed + "×";
    }
  });

  moreBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    onMenu(moreBtn, entry);
  });

  const ro = new ResizeObserver(() => {
    if (!node.isConnected) {
      ro.disconnect();
      pillCleanups.delete(node);
      return;
    }
    draw(view);
  });
  ro.observe(bars);
  pillCleanups.set(node, () => ro.disconnect());
  requestAnimationFrame(() => draw(view));

  return node;
}
