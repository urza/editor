# vrtti desktop shell

A Tauri 2 window around the deployed PWA at https://urza.github.io/editor/.
It restores native chords a browser reserves (`Ctrl+N`, `Ctrl+S`, `Ctrl+W`,
`Ctrl+Shift+N`, `Ctrl+Shift+W`), adds native disk I/O without browser permission
prompts, supports drag-and-drop and system "Open with", and self-updates via
signed manifests.

- **Web page stays live.** The shell loads the deployed GitHub Pages app, so a
  push to `main` updates the web UI in desktop installs too. The native binary
  changes only when `src-tauri/` changes.
- **No Node and no npm.** The Tauri CLI is a Cargo binary.
- **`src/lib.rs`** holds the window factory, native menu (File, Edit, View,
  Help, Debug), `vrtti:command` event forwarder, drag-and-drop / launch-arg
  `open_paths` handler, and the `page_ready` handshake (queues forwarded
  commands until the page reports ready, with an 8-second fallback). File menu
  chords map directly to page command IDs (`buffer.new`, `workspace.new`,
  `buffer.save`, `buffer.close`, `search.inFiles`); `Save As...` was removed
  in favor of context-aware file moves in the sidebar row menu.
- **Workspaces.** Every window is a workspace (`architecture.md` §14). Label
  `main` loads the plain URL; `ws-<id>` loads `?ws=<id>`. The page opens and
  focuses windows via async commands `open_workspace` and `focus_workspace`.
  Window creation never runs synchronously on main-thread event handlers
  (avoids deadlocks on Windows).
- **`src/disk.rs`** is the native disk backend (`architecture.md` §17, §31).
  Picked folders, files, and desktop space folders register as roots in
  `roots.json` in the app config directory. Twelve `disk_*` commands
  (`disk_pick_folder`, `disk_pick_file`, `disk_pick_save`, `disk_list`,
  `disk_stat`, `disk_read`, `disk_read_bytes`, `disk_write`, `disk_rename`,
  `disk_remove`, `disk_reveal`, `disk_prune`) confine paths against each root's
  canonical path, perform atomic temp-file + rename writes, recover stale roots
  when an unmounted drive returns, and return structured
  `{ code, message, path }` errors. Startup env hooks: `VRTTI_CONFIG_DIR`
  relocates `roots.json` and `VRTTI_TEST_PICK` bypasses native dialogs in tests.
- **`src/update.rs`** handles signed shell auto-updates (`architecture.md` §18,
  §32). It checks per-platform manifests (`latest-{{target}}-{{arch}}.json`) on
  a 2-hour wall-clock cadence (and on window focus), downloads updates quietly
  in the background, and broadcasts `shell.updateState` (including live download
  percent) to the page's unified in-app update button. The page gets only two
  zero-argument commands (`shell_check_update`, `shell_install_update`) and
  flushes all open windows before restarting. Startup env hooks:
  `VRTTI_NO_UPDATE`, `VRTTI_UPDATE_URL`, `VRTTI_UPDATE_PUBKEY`.
- **`src/debug.rs`** provides the Debug menu: reload, force update (clears the
  service worker and caches and reloads past CDN), diagnostics dialog, spike
  report clipboard copy, and web inspector (`devtools` feature).
- **Plugins:** `single-instance`, `window-state`, `clipboard-manager`, `dialog`
  (Rust-only), and `updater` (Rust-only).
- **Identifier:** `io.github.urza.vrtti` names the app's data directory on
  every OS. Never change it, or existing installs will lose their config and
  WebView storage.

## Build

Linux needs `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `librsvg2-dev`,
`libayatana-appindicator3-dev`, `libxdo-dev`, `libssl-dev`, `build-essential`.

```sh
cargo install tauri-cli --version '^2' --locked
cd src-tauri
cargo tauri build            # bundles in target/release/bundle/
cargo build --release        # bare executable only
cargo test                   # disk path/root rules, updater hooks, and config tests
```

CI builds Windows, Linux, and macOS on every push to `main` that touches
`src-tauri/` (`.github/workflows/desktop.yml`) and publishes them to the
`desktop-latest` release. The builds are currently unsigned, so Windows and
macOS warn on first launch.
