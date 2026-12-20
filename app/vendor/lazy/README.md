# Lazy Vendor Bundles

Files in this directory are excluded from eager service-worker precaching (`app/tools/gen_sw.py`)
and load on demand when the user uploads an attachment or adds a video. `app/sw.js` caches each
file on first fetch in `vrtti-lazy` so it remains available offline after first use.

- `tus.min.js`: `tus-js-client` UMD bundle (MIT), copied from `urza/yap`. Loaded on first tus upload.
- `mediabunny.min.js`: tree-shaken `mediabunny` 1.66.7 ESM bundle (MPL-2.0), copied from `urza/yap`.
  Loaded on first video compression via WebCodecs.
