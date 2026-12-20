// @ts-check
// Lazy-loaded tus client for resumable encrypted blob uploads to /api/tus.
// vendor/lazy/tus.min.js is loaded only when the first upload starts so normal
// text-only sessions pay zero bytes or parse time for tus.

const MB = 1024 * 1024;

/** @type {Promise<any> | null} */
let tusLoadPromise = null;

/** Load window.tus once from ./vendor/lazy/tus.min.js; resets on failure so retries work. */
function loadTus() {
  if (/** @type {any} */ (window).tus) return Promise.resolve(/** @type {any} */ (window).tus);
  if (!tusLoadPromise) {
    tusLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "./vendor/lazy/tus.min.js";
      script.async = true;
      script.onload = () => {
        const lib = /** @type {any} */ (window).tus;
        if (lib) resolve(lib);
        else {
          tusLoadPromise = null;
          reject(new Error("tus.min.js did not expose window.tus"));
        }
      };
      script.onerror = () => {
        tusLoadPromise = null;
        reject(new Error("failed to load tus client"));
      };
      document.head.append(script);
    });
  }
  return tusLoadPromise;
}

/** Pick a 1 to 5 MB chunk size based on link hint (smaller chunks survive cellular drops). */
function chooseChunkSize() {
  const conn = /** @type {any} */ (navigator).connection;
  const eff = conn?.effectiveType;
  if (eff === "slow-2g" || eff === "2g" || eff === "3g") return 1 * MB;
  if (typeof conn?.downlink === "number" && conn.downlink > 0 && conn.downlink < 2) return 1 * MB;
  return 5 * MB;
}

/**
 * Upload one encrypted blob to `/api/tus`, persisting its tus resume URL via `onTusUrl`.
 * If an existing `tusUrl` returns 404/410 on resume, automatically starts a fresh upload.
 *
 * @param {{
 *   url: string,
 *   token: string,
 *   id: string,
 *   bytes: ArrayBuffer,
 *   tusUrl?: string,
 *   onTusUrl?: (url: string | null) => void,
 *   onProgress?: (fraction: number) => void,
 *   signal?: AbortSignal,
 * }} opts
 * @returns {Promise<void>}
 */
export async function uploadBlobTus(opts) {
  const tus = await loadTus();
  try {
    await runOnce(tus, opts, opts.tusUrl || undefined);
  } catch (err) {
    // A saved tusUrl expires on the server after 24 h (404/410). Clear it and start fresh once.
    const status = /** @type {any} */ (err)?.originalResponse?.getStatus?.();
    if (opts.tusUrl && (status === 404 || status === 410)) {
      opts.onTusUrl?.(null);
      await runOnce(tus, opts, undefined);
      return;
    }
    throw err;
  }
}

/**
 * @param {any} tus
 * @param {{
 *   url: string,
 *   token: string,
 *   id: string,
 *   bytes: ArrayBuffer,
 *   onTusUrl?: (url: string | null) => void,
 *   onProgress?: (fraction: number) => void,
 *   signal?: AbortSignal,
 * }} opts
 * @param {string | undefined} resumeUrl
 * @returns {Promise<void>}
 */
function runOnce(tus, opts, resumeUrl) {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new DOMException("upload aborted", "AbortError"));
      return;
    }
    const blob = new Blob([opts.bytes], { type: "application/octet-stream" });
    let lastSavedUrl = resumeUrl || "";

    const upload = new tus.Upload(blob, {
      endpoint: opts.url.replace(/\/+$/, "") + "/api/tus",
      uploadUrl: resumeUrl || undefined,
      chunkSize: chooseChunkSize(),
      retryDelays: [0, 1000, 3000, 5000],
      // Persist resume URLs in IndexedDB `files` rows instead of localStorage fingerprints.
      storeFingerprintForResuming: false,
      removeFingerprintOnSuccess: true,
      headers: { Authorization: "Bearer " + opts.token },
      metadata: { fileId: opts.id },
      onAfterResponse: () => {
        if (upload.url && upload.url !== lastSavedUrl) {
          lastSavedUrl = upload.url;
          opts.onTusUrl?.(upload.url);
        }
      },
      onProgress: (sent, total) => {
        if (total > 0) opts.onProgress?.(Math.min(1, sent / total));
      },
      onError: (err) => {
        cleanup();
        reject(err);
      },
      onSuccess: () => {
        cleanup();
        opts.onProgress?.(1);
        opts.onTusUrl?.(null);
        resolve();
      },
    });

    const onAbort = () => {
      try {
        upload.abort();
      } catch {
        // Ignore abort errors during shutdown.
      }
      cleanup();
      reject(new DOMException("upload aborted", "AbortError"));
    };
    const cleanup = () => opts.signal?.removeEventListener("abort", onAbort);
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    upload.start();
  });
}
