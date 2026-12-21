// @ts-check
// Feature detection in one place, so platform limits stay explicit
// (architecture.md §2, §4). Modules gate on these flags instead of probing
// the platform themselves.

import { BUILD } from "../version.js";

// Desktop Chrome/Edge only. Gates the future storage/fsa.js module.
export const hasFileSystemAccess = "showDirectoryPicker" in window;

// Inside the desktop shell (src-tauri/). The shell sets the marker before any
// page script runs, so the flag is safe at import time like the others. The
// page talks to the shell through DOM events only (ui/desktop.js); the same
// build runs in a browser and in the shell.
export const isDesktop = Boolean(/** @type {any} */ (window).vrttiDesktop);

// Machine hostname reported by the desktop shell (src-tauri/src/lib.rs).
// Empty in a browser (browsers do not expose the OS hostname) and in older
// shell builds that predate this field.
export const desktopHostname =
  typeof /** @type {any} */ (window).vrttiDesktop?.hostname === "string"
    ? /** @type {any} */ (window).vrttiDesktop.hostname.trim()
    : "";

// Desktop shell display version (e.g. "26.12" or "26.12.1") reported by the
// shell in window.vrttiDesktop.version. Empty in a browser.
export const desktopVersion =
  typeof /** @type {any} */ (window).vrttiDesktop?.version === "string"
    ? /** @type {any} */ (window).vrttiDesktop.version.trim()
    : "";

// "Open location" in the row menu needs the shell command `disk_reveal`. The
// page updates from the web and the shell from its own installer, so a new
// page can run in a shell that predates the command. The shell says that it
// has it; the menu shows no item otherwise.
export const canReveal =
  isDesktop && /** @type {any} */ (window).vrttiDesktop?.reveal === true;

// "Open in default app" on desktop attachment tiles needs `disk_open_default`.
export const canOpenDefault =
  isDesktop && /** @type {any} */ (window).vrttiDesktop?.openDefault === true;

// Unified in-app desktop updater bridge (`shell_check_update`,
// `shell_install_update`, and `shell.updateState` events). Older shell builds
// lack it and continue using their native dialog until updated once.
export const hasShellUpdater =
  isDesktop && /** @type {any} */ (window).vrttiDesktop?.updater === true;

// Native Rust large-file piece-table engine (`bigfile_*` commands and
// `bigfile.progress` events). Older desktop shells fall back automatically to
// the Web Worker piece-table backend.
export const hasNativeLargeFiles =
  isDesktop && /** @type {any} */ (window).vrttiDesktop?.largeFiles === true;

// Native Rust large-file streaming format (`bigfile_format`) and per-window
// lexical start state (`lexLang` on `bigfile_window`). Older shells lack it.
export const hasNativeLargeFormat =
  isDesktop && /** @type {any} */ (window).vrttiDesktop?.largeFileFormat === true;

// "Can this device open files and folders at all?" Every gate about disk asks
// this one, because the shell reaches disk through Rust and needs no browser
// API (architecture.md §17). hasFileSystemAccess stays the narrower fact, and
// only storage/fsa.js still asks it: which backend a picker uses.
export const hasDisk = isDesktop || hasFileSystemAccess;

// Dedicated module workers. Unlock runs scrypt in one, because scrypt is
// synchronous and would freeze the UI for ~650 ms on the main thread
// (architecture.md §5). js/crypto/unlock.js still falls back to the main thread
// where this is false, so the flag reports a lost property, not a lost feature.
export const hasWorkers = typeof Worker !== "undefined";

// The update check compares this build with the live `js/version.js`, not
// with what the service worker says. The service worker's own check was the
// only test before, and on an iPhone it said "up to date" while the server
// had a newer build: reg.update() can resolve before the install starts, and
// WebKit may keep serving its old cache. The live build number is the truth.
// How long to wait for a newly discovered service worker to install and
// activate before giving up on this check.
const INSTALL_WAIT_MS = 30000;

/** @param {string} source @returns {string | null} */
function parseCommit(source) {
  const match = /"commit":\s*"([^"]+)"/.exec(source);
  return match ? match[1] : null;
}

/** The build on the server. @returns {Promise<string>} */
async function liveCommit() {
  // "live" makes sw.js let the request through to the network: its fetch
  // handler matches the cache with ignoreSearch, so a plain cache buster
  // would still get the cached, old file.
  const res = await fetch("./js/version.js?live=" + Date.now(), { cache: "no-store" });
  if (!res.ok) throw new Error("version.js: " + res.status);
  const commit = parseCommit(await res.text());
  if (!commit) throw new Error("version.js has no commit");
  return commit;
}

/**
 * The commit that Cache Storage currently serves for `./js/version.js`, or
 * null if none is cached. Matches the exact lookup sw.js uses on reload so
 * callers can tell when a background SW install already completed.
 * @returns {Promise<string | null>}
 */
export async function cachedCommit() {
  if (!("caches" in window)) return null;
  try {
    const hit = await caches.match("./js/version.js", { ignoreSearch: true });
    if (!hit) return null;
    return parseCommit(await hit.text());
  } catch {
    return null;
  }
}

/**
 * True when an active service worker is settled (nothing installing or
 * waiting) and the cache sw.js reads on reload already holds `live`.
 * @param {ServiceWorkerRegistration} reg
 * @param {string} live
 * @returns {Promise<boolean>}
 */
async function isLiveCached(reg, live) {
  if (!reg.active || reg.installing || reg.waiting) return false;
  return (await cachedCommit()) === live;
}

/**
 * Check whether the `./sw.js` currently served by the network names a cache
 * version this device does not already hold. Returns false when the CDN still
 * serves the old sw.js (Pages: max-age=600) so checks skip the 30 s wait
 * instead of stalling for an `updatefound` that will never fire. Fails open
 * (true) so WebKit on slow networks keeps the full 30 s window when a newer
 * sw.js is actually live.
 * @returns {Promise<boolean>}
 */
async function swHasUpdate() {
  if (!("caches" in window)) return true;
  try {
    const res = await fetch("./sw.js", { cache: "no-store" });
    if (!res.ok) return true;
    const match = /sw-precache\.js\?v=([0-9a-f]+)(?:-([0-9a-f]+))?/.exec(await res.text());
    if (!match) return true;
    const keys = await caches.keys();
    const hasApp = keys.includes("vrtti-" + match[1]);
    const hasSpell = !match[2] || keys.includes("vrtti-spell-" + match[2]);
    return !(hasApp && hasSpell);
  } catch {
    return true;
  }
}

/**
 * Clear old app caches before a fallback reload while keeping the emoji cache
 * and content-addressed spellcheck caches (8.9 MB of dictionaries, C4).
 */
export async function clearAppCachesForReload() {
  if (!("caches" in window)) return;
  for (const name of await caches.keys()) {
    if (
      name.startsWith("vrtti-") &&
      name !== "vrtti-emoji" &&
      name !== "vrtti-lazy" &&
      !name.startsWith("vrtti-spell-")
    ) {
      await caches.delete(name);
    }
  }
  console.log("[vrtti] cleared stale app caches for reload");
}

/**
 * Wait until a new service worker is active, or redundant, or `ms` passes.
 * @param {ServiceWorkerRegistration} reg
 * @param {ServiceWorker | null} [before]
 * @param {number} [ms]
 */
export function newWorkerSettled(reg, before = reg.active, ms = INSTALL_WAIT_MS) {
  // Fast exit: the new worker already activated during await reg.update().
  if (reg.active && reg.active !== before) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    /** @type {ServiceWorker | null} */
    let watched = null;

    const cleanup = () => {
      clearTimeout(timer);
      reg.removeEventListener("updatefound", onUpdateFound);
      if (watched) watched.removeEventListener("statechange", onStateChange);
    };
    const done = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(undefined);
    };
    const onStateChange = () => {
      if (!watched || watched.state === "activated" || watched.state === "redundant") {
        done();
      }
    };
    /** @param {ServiceWorker | null} worker */
    const follow = (worker) => {
      if (reg.active && reg.active !== before) return done();
      if (!worker) return done();
      // Check current state before attaching: a fast worker can already be
      // activated or redundant before follow() runs, so statechange will not
      // fire again.
      if (worker.state === "activated" || worker.state === "redundant") return done();
      watched = worker;
      worker.addEventListener("statechange", onStateChange);
    };
    const onUpdateFound = () => follow(reg.installing);

    const timer = setTimeout(done, ms);
    const existing = reg.installing ?? reg.waiting;
    if (existing) {
      follow(existing);
      return;
    }
    reg.addEventListener("updatefound", onUpdateFound, { once: true });
  });
}

/**
 * @typedef {{
 *   status: "upToDate" | "ready" | "installing" | "pendingCdn" | "error",
 *   commit?: string,
 *   clearCacheOnReload?: boolean,
 *   message?: string,
 * }} PageUpdateResult
 */

/**
 * Check whether the server has a newer page build and warm its service worker
 * cache quietly in the background. Never calls `location.reload()`: the
 * caller (`model/updates.js`) surfaces a quiet in-app button so the user
 * chooses when to reload.
 * @param {{ auto?: boolean, installWaitMs?: number, onDownloading?: (commit: string) => void }} [opts]
 * @returns {Promise<PageUpdateResult>}
 */
export async function checkPageUpdate(opts = {}) {
  let live;
  try {
    live = await liveCommit();
  } catch (err) {
    console.log("[vrtti] update check failed:", err);
    return {
      status: "error",
      message: navigator.onLine
        ? "Could not check for updates."
        : "Offline: could not check for updates.",
    };
  }
  if (live === BUILD.commit) {
    return { status: "upToDate", commit: live };
  }

  console.log("[vrtti] newer build available:", BUILD.commit, "->", live);
  const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
  if (!reg) {
    return { status: "ready", commit: live, clearCacheOnReload: false };
  }

  // Fast path: index.html registers sw.js at boot, so on fast internet the
  // new worker often installs and activates before the check runs.
  if (await isLiveCached(reg, live)) {
    return { status: "ready", commit: live, clearCacheOnReload: false };
  }

  let took = false;
  const before = reg.active;
  try {
    await reg.update();
    if ((reg.active && reg.active !== before) || (await isLiveCached(reg, live))) {
      took = true;
    } else if (reg.installing || reg.waiting || (await swHasUpdate())) {
      opts.onDownloading?.(live);
      await newWorkerSettled(reg, before, opts.installWaitMs);
      took = Boolean(reg.active && reg.active !== before) || (await cachedCommit()) === live;
    }
  } catch (err) {
    console.log("[vrtti] service worker update failed:", err);
  }

  if (took) {
    return { status: "ready", commit: live, clearCacheOnReload: false };
  }
  if (reg.installing || reg.waiting) {
    console.log("[vrtti] service worker is still installing; keeping caches");
    return { status: "installing", commit: live };
  }
  // CDN edge still serves the previous sw.js (Pages: max-age=600). Background
  // checks stay quiet and try again later without touching offline caches; a
  // manual check marks the update ready and clears stale app caches only when
  // the user clicks reload.
  if (opts.auto) {
    console.log("[vrtti] server has build", live, "but sw.js is not updated yet; retrying later");
    return { status: "pendingCdn", commit: live };
  }
  return { status: "ready", commit: live, clearCacheOnReload: true };
}

export async function requestPersistence() {
  if (!navigator.storage || !navigator.storage.persist) return false;
  try {
    const granted = await navigator.storage.persist();
    console.log("[vrtti] persistent storage:", granted);
    return granted;
  } catch (err) {
    console.log("[vrtti] persistent storage unavailable:", err);
    return false;
  }
}

/**
 * Is the origin already under a persistent-storage grant? A browser without
 * the API (iOS Safari today) reports false: no grant is the honest answer,
 * and it is also the state the settings panel should show.
 * @returns {Promise<boolean>}
 */
export async function isPersisted() {
  if (!navigator.storage || !navigator.storage.persisted) return false;
  try {
    return await navigator.storage.persisted();
  } catch {
    return false;
  }
}

/**
 * Rough usage and quota in bytes, or null where the API is missing. Both
 * numbers are deliberately fuzzy in every browser; they answer "am I near the
 * limit", nothing finer.
 * @returns {Promise<{usage: number, quota: number} | null>}
 */
export async function storageEstimate() {
  if (!navigator.storage || !navigator.storage.estimate) return null;
  try {
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    return { usage, quota };
  } catch {
    return null;
  }
}
