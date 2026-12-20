// @ts-check
// Microphone voice recorder with live 48-bar level meter, ported from urza/yap.
// Prefers audio/webm;codecs=opus with audio/mp4 fallback on WebKit/Safari,
// caps recordings at 5 minutes, and computes a 48-char base-36 waveform string.

const MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
const BARS = 48;
const SAMPLE_MS = 100;

export const MIN_VOICE_MS = 1000;
export const MAX_VOICE_MS = 5 * 60 * 1000;

export function isRecorderSupported() {
  return Boolean(navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined");
}

/**
 * Start microphone recording inside a user gesture (Safari requires AudioContext
 * creation before the first await).
 *
 * @param {{
 *   maxMs?: number,
 *   onLevel?: (levels: number[]) => void,
 *   onTick?: (elapsedMs: number) => void,
 * }} opts
 */
export function startRecording({ maxMs = MAX_VOICE_MS, onLevel, onTick } = {}) {
  const AudioCtx = window.AudioContext || /** @type {any} */ (window).webkitAudioContext;
  const ctx = AudioCtx ? new AudioCtx() : null;
  ctx?.resume().catch(() => {});

  /** @type {number[]} */
  const levels = [];
  /** @type {Blob[]} */
  const chunks = [];
  /** @type {MediaRecorder | null} */
  let recorder = null;
  /** @type {MediaStream | null} */
  let stream = null;
  let cancelled = false;
  let startedAt = 0;
  let meter = 0;
  let cap = 0;

  /** @type {(value: { blob: Blob, durationMs: number, peaks: string, mimeType: string } | null) => void} */
  let finish = () => {};
  const done = new Promise((resolve) => {
    finish = resolve;
  });

  const stop = () => {
    if (recorder && recorder.state === "recording") recorder.stop();
  };

  const onVisibility = () => {
    if (startedAt && Date.now() - startedAt >= maxMs) stop();
  };

  const release = () => {
    clearInterval(meter);
    clearTimeout(cap);
    document.removeEventListener("visibilitychange", onVisibility);
    stream?.getTracks().forEach((t) => t.stop());
    ctx?.close().catch(() => {});
  };

  const begin = () => {
    if (!stream) return;
    const mimeType = MIME_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    });
    recorder.addEventListener("stop", () => {
      const actualMime = recorder?.mimeType || mimeType || "audio/webm";
      const elapsed = startedAt ? Date.now() - startedAt : 0;
      release();
      if (cancelled) {
        finish(null);
        return;
      }
      finish({
        blob: new Blob(chunks, { type: actualMime }),
        durationMs: elapsed,
        peaks: peaksOf(levels),
        mimeType: actualMime,
      });
    });
    stream.getAudioTracks()[0]?.addEventListener("ended", () => {
      if (recorder?.state === "recording") recorder.stop();
    });

    try {
      if (!ctx) throw new Error("no audio context");
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      // Do not connect to destination so live microphone audio never feeds back.
      ctx.createMediaStreamSource(stream).connect(analyser);
      const buf = new Uint8Array(analyser.fftSize);
      meter = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= maxMs) {
          stop();
          return;
        }
        analyser.getByteTimeDomainData(buf);
        let peak = 0;
        for (let i = 0; i < buf.length; i++) {
          peak = Math.max(peak, Math.abs(buf[i] - 128));
        }
        levels.push(peak / 128);
        onLevel?.(levels);
        onTick?.(elapsed);
      }, SAMPLE_MS);
    } catch {
      meter = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= maxMs) {
          stop();
          return;
        }
        onTick?.(elapsed);
      }, SAMPLE_MS);
    }

    startedAt = Date.now();
    document.addEventListener("visibilitychange", onVisibility);
    recorder.start();
    cap = setTimeout(stop, maxMs);
  };

  const ready = (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      release();
      finish(null);
      throw err;
    }
    if (cancelled) {
      release();
      finish(null);
      return;
    }
    try {
      begin();
    } catch (err) {
      release();
      finish(null);
      throw err;
    }
  })();

  const cancel = () => {
    cancelled = true;
    stop();
    if (!stream) finish(null);
  };

  return { ready, done, stop, cancel };
}

/**
 * Reduce recorded samples to a 48-char base-36 waveform string (`0`..`z`).
 * @param {number[]} levels @param {number} [bars]
 */
function peaksOf(levels, bars = BARS) {
  if (!levels.length) return "6".repeat(bars);
  let max = 0;
  for (const l of levels) max = Math.max(max, l);
  if (!max) return "2".repeat(bars);
  let out = "";
  for (let i = 0; i < bars; i++) {
    const from = Math.floor((i * levels.length) / bars);
    const to = Math.max(from + 1, Math.floor(((i + 1) * levels.length) / bars));
    let peak = 0;
    for (let j = from; j < to; j++) peak = Math.max(peak, levels[j]);
    out += Math.round((peak / max) * 35).toString(36);
  }
  return out;
}
