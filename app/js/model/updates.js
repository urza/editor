// @ts-check
// Unified update controller for both the web page (service worker / version.js)
// and the desktop shell (src-tauri/src/update.rs).
//
// Updates never interrupt typing: page builds precache quietly and desktop
// shell installers download in the background, then surface one calm in-app
// button in the status bar (and Settings > App). Clicking it flushes pending
// saves across all open windows before reloading or restarting.

import { BUILD } from "../version.js";
import {
  cachedCommit,
  checkPageUpdate,
  clearAppCachesForReload,
  desktopVersion,
  hasShellUpdater,
} from "./capabilities.js";
import { on, post } from "./channel.js";

const LAST_CHECK_KEY = "vrtti.lastPageCheck";
const AUTO_CHECK_MIN_MS = 5 * 60 * 1000;
const AUTO_CHECK_PERIOD_MS = 30 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 3000;
const FLUSH_TIMEOUT_MS = 2500;
const INFO_CLEAR_MS = 4500;
const DETAIL_CLEAR_MS = 8000;

/** @type {EventTarget} */
export const updateEvents = new EventTarget();

/**
 * @typedef {{
 *   phase: "idle" | "checking" | "downloading" | "ready" | "reloading" | "upToDate" | "error",
 *   version: string | null,
 *   clearCacheOnReload: boolean,
 *   message: string | null,
 *   manual: boolean,
 * }} PageState
 */

/**
 * @typedef {{
 *   status: "idle" | "checking" | "downloading" | "ready" | "installing" | "upToDate" | "notUpdatable" | "error",
 *   version?: string,
 *   percent?: number,
 *   notes?: string,
 *   reason?: string,
 *   message?: string,
 *   manual?: boolean,
 * }} ShellState
 */

/**
 * @typedef {{
 *   kind: "idle" | "busy" | "ready" | "info" | "error",
 *   action?: "reload" | "restart" | "details",
 *   label: string,
 *   title: string,
 *   details?: string,
 *   clickable: boolean,
 *   hasReady: boolean,
 *   settingsValue: string,
 *   settingsHint: string,
 *   settingsBusy: boolean,
 *   railStatus: string,
 * }} UpdateView
 */

/** @type {PageState} */
let page = {
  phase: "idle",
  version: null,
  clearCacheOnReload: false,
  message: null,
  manual: false,
};

/** @type {ShellState} */
let shell = { status: "idle" };

/** @type {string | null} */
let lastNotUpdatableReason = null;

const builtLabel = "Built " + new Date(BUILD.builtAt).toLocaleString();

function idleVersionText() {
  return desktopVersion ? `vrtti ${desktopVersion} · ${BUILD.commit}` : BUILD.commit;
}

function idleRailStatus() {
  return desktopVersion ? `${desktopVersion} · ${BUILD.commit}` : BUILD.commit;
}

/**
 * Derive one quiet UI snapshot from both the page and shell tracks.
 * @returns {UpdateView}
 */
export function getUpdateView() {
  const baseHint = lastNotUpdatableReason
    ? `${builtLabel} · ${lastNotUpdatableReason}`
    : builtLabel;

  if (shell.status === "installing") {
    const ver = shell.version ? `vrtti ${shell.version}` : "vrtti";
    return {
      kind: "busy",
      label: "Restarting…",
      title: `Installing ${ver} and restarting…`,
      clickable: false,
      hasReady: false,
      settingsValue: "restarting…",
      settingsHint: baseHint,
      settingsBusy: true,
      railStatus: "updating",
    };
  }

  if (page.phase === "reloading") {
    return {
      kind: "busy",
      label: "Reloading…",
      title: page.version ? `Reloading into build ${page.version}…` : "Reloading…",
      clickable: false,
      hasReady: false,
      settingsValue: "reloading…",
      settingsHint: baseHint,
      settingsBusy: true,
      railStatus: "updating",
    };
  }

  if (shell.status === "ready") {
    const ver = shell.version ?? "new version";
    const both = page.phase === "ready" && page.version;
    const summary = both
      ? `vrtti ${ver} and page ${page.version} are ready. Click to save and restart.`
      : `vrtti ${ver} is ready. Click to save and restart.`;
    const title = shell.notes ? `${summary}\n${shell.notes}` : summary;
    const hint = shell.notes ? `${builtLabel} · ${shell.notes}` : builtLabel;
    return {
      kind: "ready",
      action: "restart",
      label: "Restart to update",
      title,
      clickable: true,
      hasReady: true,
      settingsValue: both ? `vrtti ${ver} + ${page.version} ready` : `vrtti ${ver} ready`,
      settingsHint: hint,
      settingsBusy: false,
      railStatus: "update ready",
    };
  }

  const shellDownloading = shell.status === "downloading";
  const pct = typeof shell.percent === "number" ? `${shell.percent}%` : null;

  if (shellDownloading && shell.manual) {
    const ver = shell.version ? `vrtti ${shell.version}` : "update";
    return {
      kind: "busy",
      label: pct ? `Downloading ${pct}` : "Downloading update…",
      title: `Downloading ${ver}…`,
      clickable: false,
      hasReady: false,
      settingsValue: pct ? `downloading ${ver} (${pct})` : `downloading ${ver}…`,
      settingsHint: baseHint,
      settingsBusy: true,
      railStatus: pct ? `downloading ${pct}` : "downloading",
    };
  }

  if (page.phase === "ready") {
    const commit = page.version ?? "new build";
    const settingsValue = shellDownloading
      ? pct
        ? `downloading vrtti ${shell.version ?? ""} (${pct})`.trim()
        : `downloading vrtti ${shell.version ?? ""}…`.trim()
      : `update ready (${commit})`;
    return {
      kind: "ready",
      action: "reload",
      label: "Update ready",
      title: `New build (${commit}) is ready. Click to reload.`,
      clickable: true,
      hasReady: true,
      settingsValue,
      settingsHint: baseHint,
      settingsBusy: false,
      railStatus: "update ready",
    };
  }

  const pageBusy = (page.phase === "checking" || page.phase === "downloading") && page.manual;
  const shellChecking = shell.status === "checking" && Boolean(shell.manual);
  if (pageBusy || shellChecking) {
    const downloading = page.phase === "downloading";
    return {
      kind: "busy",
      label: downloading ? "Downloading update…" : "Checking…",
      title: downloading ? "Downloading new page build…" : "Checking for updates…",
      clickable: false,
      hasReady: false,
      settingsValue: downloading ? "downloading…" : "checking…",
      settingsHint: baseHint,
      settingsBusy: true,
      railStatus: idleRailStatus(),
    };
  }

  if (shell.status === "notUpdatable") {
    const reason = shell.reason || "This copy cannot update itself.";
    if (page.phase === "error" && page.manual) {
      const combined = `${page.message || "Could not check page updates."}\n\n${reason}`;
      return {
        kind: "error",
        action: "details",
        label: "Check failed",
        title: combined,
        details: combined,
        clickable: true,
        hasReady: false,
        settingsValue: "check failed",
        settingsHint: baseHint,
        settingsBusy: false,
        railStatus: idleRailStatus(),
      };
    }
    return {
      kind: "info",
      action: "details",
      label: "Cannot self-update",
      title: `${reason}\nClick for details.`,
      details: reason,
      clickable: true,
      hasReady: false,
      settingsValue: "page up to date",
      settingsHint: baseHint,
      settingsBusy: false,
      railStatus: idleRailStatus(),
    };
  }

  if (shell.status === "error" && shell.manual) {
    const msg = shell.message || "Could not check for updates.";
    return {
      kind: "error",
      action: "details",
      label: "Check failed",
      title: `${msg}\nClick for details.`,
      details: msg,
      clickable: true,
      hasReady: false,
      settingsValue: "check failed",
      settingsHint: baseHint,
      settingsBusy: false,
      railStatus: idleRailStatus(),
    };
  }

  if (page.phase === "error" && page.manual) {
    const msg = page.message || "Could not check for updates.";
    return {
      kind: "error",
      action: "details",
      label: navigator.onLine ? "Check failed" : "Offline",
      title: msg,
      details: msg,
      clickable: true,
      hasReady: false,
      settingsValue: navigator.onLine ? "check failed" : "offline",
      settingsHint: baseHint,
      settingsBusy: false,
      railStatus: idleRailStatus(),
    };
  }

  if (
    !shellDownloading &&
    ((page.phase === "upToDate" && page.manual) || shell.status === "upToDate")
  ) {
    const title = desktopVersion
      ? `vrtti ${desktopVersion} and page ${BUILD.commit} are up to date.`
      : `Build ${BUILD.commit} is up to date.`;
    return {
      kind: "info",
      label: "Up to date",
      title,
      clickable: false,
      hasReady: false,
      settingsValue: "up to date",
      settingsHint: baseHint,
      settingsBusy: false,
      railStatus: idleRailStatus(),
    };
  }

  // Quiet background shell download: invisible in the status bar, visible if
  // the user opens Settings > App to inspect version status.
  if (shellDownloading) {
    const ver = shell.version ? `vrtti ${shell.version}` : "update";
    return {
      kind: "idle",
      label: "",
      title: "",
      clickable: false,
      hasReady: false,
      settingsValue: pct ? `downloading ${ver} (${pct})` : `downloading ${ver}…`,
      settingsHint: baseHint,
      settingsBusy: false,
      railStatus: idleRailStatus(),
    };
  }

  return {
    kind: "idle",
    label: "",
    title: "",
    clickable: false,
    hasReady: false,
    settingsValue: idleVersionText(),
    settingsHint: baseHint,
    settingsBusy: false,
    railStatus: idleRailStatus(),
  };
}

function emit() {
  updateEvents.dispatchEvent(new Event("change"));
}

function readLastCheck() {
  try {
    return Number(localStorage.getItem(LAST_CHECK_KEY)) || 0;
  } catch {
    return 0;
  }
}

function writeLastCheck(ts) {
  try {
    localStorage.setItem(LAST_CHECK_KEY, String(ts));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function markReloadingFlag() {
  try {
    sessionStorage.setItem("vrtti.reloading", "1");
  } catch {
    // Ignore storage restrictions.
  }
}

/**
 * @param {{
 *   flushAllWindows: () => Promise<void>,
 *   checkShell: () => Promise<void>,
 *   installShell: () => Promise<void>,
 *   showDetails: (title: string, text: string) => void,
 * }} deps
 */
export function createUpdateManager({ flushAllWindows, checkShell, installShell, showDetails }) {
  let pageCheckInFlight = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let clearTimer;

  function cancelClearTimer() {
    clearTimeout(clearTimer);
    clearTimer = undefined;
  }

  function scheduleClearIfSettled() {
    cancelClearTimer();
    const pageActive =
      pageCheckInFlight ||
      page.phase === "checking" ||
      page.phase === "downloading" ||
      page.phase === "reloading";
    const shellActive =
      shell.status === "checking" ||
      shell.status === "downloading" ||
      shell.status === "installing";
    if (pageActive || shellActive) return;

    const isTransientPage = page.phase === "upToDate" || page.phase === "error";
    const isTransientShell =
      shell.status === "upToDate" ||
      shell.status === "notUpdatable" ||
      shell.status === "error";
    if (!isTransientPage && !isTransientShell) return;

    const hasDetails =
      shell.status === "notUpdatable" ||
      shell.status === "error" ||
      page.phase === "error";
    clearTimer = setTimeout(() => {
      clearTimer = undefined;
      if (page.phase === "upToDate" || page.phase === "error") {
        page = { phase: "idle", version: null, clearCacheOnReload: false, message: null, manual: false };
      }
      if (
        shell.status === "upToDate" ||
        shell.status === "notUpdatable" ||
        shell.status === "error"
      ) {
        shell = { status: "idle" };
      }
      emit();
    }, hasDetails ? DETAIL_CLEAR_MS : INFO_CLEAR_MS);
  }

  /** @param {string} commit @param {boolean} [clearCacheOnReload] @param {boolean} [broadcast] */
  function markPageReady(commit, clearCacheOnReload = false, broadcast = true) {
    if (!commit || commit === BUILD.commit) return;
    const same =
      page.phase === "ready" &&
      page.version === commit &&
      page.clearCacheOnReload === clearCacheOnReload;
    if (same) return;
    cancelClearTimer();
    page = {
      phase: "ready",
      version: commit,
      clearCacheOnReload,
      message: null,
      manual: false,
    };
    emit();
    if (broadcast) {
      post("update-state", {
        page: { version: commit, clearCacheOnReload },
      });
    }
  }

  // Receive ready page updates discovered by sibling windows so all windows
  // show the button simultaneously without duplicating network checks.
  on("update-state", (payload) => {
    const incoming = payload?.page;
    if (incoming?.version && incoming.version !== BUILD.commit) {
      markPageReady(incoming.version, Boolean(incoming.clearCacheOnReload), false);
    }
  });

  // Another window already flushed all windows and triggered a page reload.
  on("app-reload", () => {
    markReloadingFlag();
    location.reload();
  });

  // Instant zero-request detection when the boot SW registration finishes
  // installing and activates a newer build.
  if ("serviceWorker" in navigator) {
    let hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController) {
        hadController = true;
        return;
      }
      void cachedCommit().then((commit) => {
        if (commit && commit !== BUILD.commit) {
          markPageReady(commit, false, true);
        }
      });
    });
  }

  /**
   * Receive shell update state pushed from src-tauri/src/update.rs.
   * @param {ShellState | null | undefined} next
   */
  function setShellState(next) {
    if (!next || typeof next.status !== "string") return;
    if (next.status === "notUpdatable" && next.reason) {
      lastNotUpdatableReason = next.reason;
    }
    if (
      (next.status === "downloading" || next.status === "ready") &&
      page.phase === "upToDate"
    ) {
      page = { phase: "idle", version: null, clearCacheOnReload: false, message: null, manual: false };
    }
    shell = next;
    emit();
    scheduleClearIfSettled();
  }

  /**
   * Check for page updates (and desktop shell updates when manual).
   * @param {{ manual?: boolean, includeShell?: boolean }} [opts]
   */
  async function checkAll(opts = {}) {
    const manual = Boolean(opts.manual);
    const includeShell = opts.includeShell !== false;

    if (!manual) {
      const now = Date.now();
      if (now - readLastCheck() < AUTO_CHECK_MIN_MS) return;
      writeLastCheck(now);
    } else {
      cancelClearTimer();
      writeLastCheck(Date.now());
      if (includeShell && hasShellUpdater) {
        void checkShell().catch((err) =>
          console.log("[vrtti] shell_check_update failed:", err)
        );
      }
    }

    if (pageCheckInFlight) {
      if (manual && page.phase !== "ready") {
        page = { ...page, manual: true };
        emit();
      }
      return;
    }

    pageCheckInFlight = true;
    const prevReady =
      page.phase === "ready" && page.version
        ? { version: page.version, clearCacheOnReload: page.clearCacheOnReload }
        : null;

    if (manual && !prevReady) {
      page = { phase: "checking", version: null, clearCacheOnReload: false, message: null, manual: true };
      emit();
    }

    try {
      const result = await checkPageUpdate({
        auto: !manual,
        onDownloading: () => {
          if (!prevReady && (manual || page.manual)) {
            page = { ...page, phase: "downloading", manual: true };
            emit();
          }
        },
      });

      if (result.status === "ready" && result.commit) {
        markPageReady(result.commit, Boolean(result.clearCacheOnReload), true);
      } else if (prevReady) {
        // Keep an already-cached ready update intact if a follow-up check failed
        // or found nothing newer.
        page = {
          phase: "ready",
          version: prevReady.version,
          clearCacheOnReload: prevReady.clearCacheOnReload,
          message: null,
          manual: false,
        };
        emit();
      } else if (result.status === "upToDate") {
        page = manual || page.manual
          ? { phase: "upToDate", version: result.commit ?? BUILD.commit, clearCacheOnReload: false, message: null, manual: true }
          : { phase: "idle", version: null, clearCacheOnReload: false, message: null, manual: false };
        emit();
      } else if (result.status === "installing") {
        page = manual || page.manual
          ? { phase: "downloading", version: result.commit ?? null, clearCacheOnReload: false, message: null, manual: true }
          : { phase: "idle", version: null, clearCacheOnReload: false, message: null, manual: false };
        emit();
      } else if (result.status === "error") {
        page = manual || page.manual
          ? { phase: "error", version: null, clearCacheOnReload: false, message: result.message ?? "Check failed.", manual: true }
          : { phase: "idle", version: null, clearCacheOnReload: false, message: null, manual: false };
        emit();
      } else {
        // pendingCdn during automatic check: stay quiet.
        page = { phase: "idle", version: null, clearCacheOnReload: false, message: null, manual: false };
        emit();
      }
    } finally {
      pageCheckInFlight = false;
      scheduleClearIfSettled();
    }
  }

  /** Safely flush edits across all windows and apply the ready update. */
  async function applyUpdate() {
    const safeFlush = () =>
      Promise.race([
        flushAllWindows().catch((err) => console.log("[vrtti] flush before update failed:", err)),
        new Promise((resolve) => setTimeout(resolve, FLUSH_TIMEOUT_MS)),
      ]);

    if (shell.status === "ready") {
      const prevShell = shell;
      shell = { status: "installing", version: prevShell.version };
      emit();
      await safeFlush();
      try {
        await installShell();
      } catch (err) {
        shell = prevShell;
        emit();
        showDetails("Update failed", String(/** @type {any} */ (err)?.message || err));
      }
      return;
    }

    if (page.phase === "ready") {
      const clearCaches = page.clearCacheOnReload;
      const commit = page.version;
      page = { ...page, phase: "reloading" };
      emit();
      await safeFlush();
      if (clearCaches) {
        await clearAppCachesForReload();
      }
      markReloadingFlag();
      post("app-reload", { commit });
      location.reload();
    }
  }

  function showCurrentDetails() {
    const view = getUpdateView();
    if (!view.details) return;
    showDetails("Update status", view.details);
  }

  function startAutoChecks() {
    // Also detect an update the boot SW already finished caching before
    // this module loaded (only when an active SW is settled, never on a stale
    // cache with no active worker).
    if ("serviceWorker" in navigator) {
      void navigator.serviceWorker
        .getRegistration()
        .then(async (reg) => {
          if (!reg?.active || reg.installing || reg.waiting) return;
          const commit = await cachedCommit();
          if (commit && commit !== BUILD.commit) {
            markPageReady(commit, false, true);
          }
        })
        .catch(() => {});
    }

    setTimeout(() => void checkAll({ manual: false }), FIRST_CHECK_DELAY_MS);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void checkAll({ manual: false });
    });
    window.addEventListener("focus", () => {
      void checkAll({ manual: false });
    });
    setInterval(() => {
      if (document.visibilityState === "visible") void checkAll({ manual: false });
    }, AUTO_CHECK_PERIOD_MS);
  }

  return {
    checkAll,
    applyUpdate,
    setShellState,
    showCurrentDetails,
    startAutoChecks,
  };
}
