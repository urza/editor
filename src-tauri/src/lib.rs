//! The desktop shell: native windows around the deployed PWA, plus the
//! Sublime chords a browser cannot give up (desktop-wrapper.md). Nothing of
//! the editor lives here. The page comes from GitHub Pages, so a push to main
//! still updates the desktop app (desktop-wrapper-tauri-vs-wails.md §4.6,
//! shape A). Every window is a workspace (architecture.md §14): the main one
//! has the label "main" and the plain URL, the others "ws-<id>" and `?ws=<id>`.
//! A file from outside (a drop, "Open with", a launch argument) becomes a
//! disk root here and opens in the page (architecture.md §24).

mod bigfile;
mod bigfile_lang;
mod debug;
mod disk;
mod update;

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::Value;
use tauri::menu::{
    CheckMenuItem, CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder, Submenu, SubmenuBuilder,
};
use tauri::webview::{PageLoadEvent, PermissionKind, PermissionResponse};
use tauri::{
    AppHandle, DragDropEvent, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

/// Where the page comes from.
const APP_URL: &str = "https://urza.github.io/editor/";

/// The main workspace id (architecture.md §14): its window has no `?ws=`.
const MAIN: &str = "main";

/// Menu id, label, accelerator. The ids are the page's command ids
/// (app/js/commands/registry.js). The menu handler forwards them verbatim and
/// never knows what a command does, so a new chord is one line here and one
/// command on the page side. `CmdOrCtrl` gives Cmd on macOS and Ctrl elsewhere.
const CHORDS: [(&str, &str, &str); 6] = [
    ("buffer.new", "New", "CmdOrCtrl+N"),
    ("workspace.new", "New Window", "CmdOrCtrl+Shift+N"),
    ("buffer.save", "Save", "CmdOrCtrl+S"),
    // No "Save As…": a static shell label promises an untracked copy, while a
    // file-backed note in vrtti moves its single file link via the row menu.
    ("attach.pick", "Attach File…", "CmdOrCtrl+Shift+A"),
    ("buffer.close", "Close", "CmdOrCtrl+W"),
    ("search.inFiles", "Find in Files…", "CmdOrCtrl+Shift+F"),
];

/// File > Record Voice Memo: no accelerator because voice capture is occasional on desktop.
const FILE_RECORD_VOICE: (&str, &str) = ("attach.record", "Record Voice Memo");

/// Edit menu, id and label: Edit > Line, Edit > Convert Case, and Sort Lines
/// at the top. The ids are the page's command ids too (app/js/editor/
/// transform.js) and go to the focused window like the chords. No
/// accelerators, on purpose: the keys live in the page's CodeMirror keymap,
/// where they act only while the editor has focus. A native accelerator
/// fires with the focus anywhere, and Alt+Up typed in the search field would
/// move a line of the note. muda also cannot show a two-stroke chord such as
/// Ctrl+K, Ctrl+U.
const EDIT_LINE: [(&str, &str); 5] = [
    ("edit.moveLineUp", "Move Line Up"),
    ("edit.moveLineDown", "Move Line Down"),
    ("edit.duplicateLine", "Duplicate Line"),
    ("edit.deleteLine", "Delete Line"),
    ("edit.joinLines", "Join Lines"),
];
const EDIT_CASE: [(&str, &str); 4] = [
    ("edit.upperCase", "Upper Case"),
    ("edit.lowerCase", "Lower Case"),
    ("edit.titleCase", "Title Case"),
    ("edit.swapCase", "Swap Case"),
];
const EDIT_SORT: (&str, &str) = ("edit.sortLines", "Sort Lines");
const EDIT_FORMAT: (&str, &str) = ("edit.formatDocument", "Format Document");

/// A menu id the page runs as a command, in the focused window.
fn is_page_command(id: &str) -> bool {
    CHORDS.iter().any(|(chord, _, _)| *chord == id)
        || id == FILE_RECORD_VOICE.0
        || EDIT_LINE
            .iter()
            .chain(EDIT_CASE.iter())
            .chain([EDIT_SORT, EDIT_FORMAT].iter())
            .any(|(command, _)| *command == id)
}

/// Shell-side menu item: closes the focused window natively, which the page
/// cannot do for a window it did not open. Goes through CloseRequested, so
/// the workspace dissolves like on any other close.
const CLOSE_WINDOW: &str = "shell.closeWindow";

/// View > Word Wrap, a check item. The page owns the setting
/// (app/js/ui/wordwrap.js, localStorage); the shell only shows it. A click
/// sends the item's new state to every window as this command, and each page
/// reports its value back through `set_word_wrap`, which sets the mark. So
/// the mark follows the pages, at boot and after every click, and a
/// disagreement heals on the next report instead of sticking.
const WORD_WRAP: &str = "view.wordWrap";

/// The check items the page reports into. Managed state, because the menu
/// handler and `set_word_wrap` both need the handle, and `Menu::get` looks
/// one level deep only.
struct ViewMenu<R: Runtime> {
    word_wrap: CheckMenuItem<R>,
}

/// The ready handshake (desktop-wrapper-goose-patterns.md §1). A command for
/// a window whose page has no listener yet waits here; the page calls
/// `page_ready` once its bridge listens, and the queue drains. A page load
/// starting again (reload, Force update) takes the window back to not ready.
/// The queue is keyed by label, not by window, so a command for a window that
/// does not exist yet (a file opened on macOS with every window closed) waits
/// for that window's first `page_ready` too.
#[derive(Default)]
struct Shell {
    ready: HashSet<String>,
    pending: HashMap<String, Vec<(String, Option<Value>)>>,
    /// The page build each window reported with `page_ready`, for Help >
    /// About. An older page reports none.
    builds: HashMap<String, String>,
    /// Windows whose page opted into the in-app update UI (`updateUi: true` in
    /// `page_ready`). While at least one window has it, shell updates appear in
    /// the status bar and Settings instead of opening modal OS dialogs.
    update_ui: HashSet<String>,
    /// The window the user used last. An "Open with" arrives while Explorer
    /// or Finder has focus, when every vrtti window reports unfocused, and
    /// it belongs where the user was working, not in main by default.
    focused: Option<String>,
}

/// A page that never calls `page_ready` is an older build of the page: the
/// service worker or the CDN edge can serve one for a while after a deploy.
/// The shell must not go deaf on it, so this long after a page load finishes
/// the window counts as ready anyway. The new page calls in well before.
const READY_FALLBACK: Duration = Duration::from_secs(8);

pub fn run() {
    let app = tauri::Builder::default()
        // First, as its docs require. A second launch on Windows or Linux
        // hands its arguments to this instance and exits; two processes on
        // one WebView2 profile would not even open (goose patterns §2).
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            // "Open with", Shift+drop on the taskbar button, `vrtti x.md` in
            // a terminal: the file is the second launch's argument (§24).
            let paths = paths_from_args(argv.iter().skip(1), Path::new(&cwd));
            if paths.is_empty() {
                open_or_focus(app.clone(), MAIN);
            } else {
                open_paths(app, None, paths);
            }
        }))
        // Every window remembers its own bounds, by label (goose patterns §2:
        // the plugin saves and restores the same bounds flavour, which is
        // the trap goose fell into with a hand-written keeper).
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_clipboard_manager::init())
        // The three file pickers of the native disk backend (architecture.md
        // §17). Only src/disk.rs calls it: the capability grants the page no
        // dialog permission, so a page script cannot open a picker by itself.
        .plugin(tauri_plugin_dialog::init())
        // Shell auto-update (architecture.md §18, src/update.rs). Rust only,
        // like the dialog plugin: the page gets no updater permission.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Mutex::new(Shell::default()))
        .manage(bigfile::BigFiles::new())
        .invoke_handler(tauri::generate_handler![
            open_workspace,
            focus_workspace,
            close_workspace,
            page_ready,
            set_word_wrap,
            update::shell_check_update,
            update::shell_install_update,
            disk::disk_pick_folder,
            disk::disk_pick_file,
            disk::disk_pick_save,
            disk::disk_list,
            disk::disk_stat,
            disk::disk_read,
            disk::disk_read_bytes,
            disk::disk_write,
            disk::disk_write_bytes,
            disk::disk_mkdir,
            disk::disk_rename,
            disk::disk_remove,
            disk::disk_remove_dir,
            disk::disk_reveal,
            disk::disk_open_default,
            disk::disk_prune,
            bigfile::bigfile_open,
            bigfile::bigfile_cancel,
            bigfile::bigfile_window,
            bigfile::bigfile_edit,
            bigfile::bigfile_undo,
            bigfile::bigfile_redo,
            bigfile::bigfile_search,
            bigfile::bigfile_replace_all,
            bigfile::bigfile_save,
            bigfile::bigfile_close,
            bigfile::bigfile_read_range,
            bigfile::bigfile_format
        ])
        .menu(build_menu)
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if is_page_command(id) {
                if let Some(window) = debug::target_window(app) {
                    deliver(app, window.label(), id, None);
                }
            } else if id == WORD_WRAP {
                word_wrap_clicked(app);
            } else if id == CLOSE_WINDOW {
                // Only a window that really has focus, never a guessed one
                // (goose patterns §2): a guess could close main at launch.
                if let Some(window) = app
                    .webview_windows()
                    .into_values()
                    .find(|window| window.is_focused().unwrap_or(false))
                {
                    let _ = window.close();
                }
            } else if !debug::handle(app, id) {
                // Predefined items (Quit, Copy, ...) act on their own.
                update::handle(app, id);
            }
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { .. } => {
                // The plugin saves on RunEvent::Exit only, and the last window
                // closing on Linux exited without that event in the harness.
                // Save here, while the closing window still has its bounds.
                let _ = window.app_handle().save_window_state(StateFlags::all());
                on_close_requested(window.app_handle(), window.label());
            }
            WindowEvent::Destroyed => forget_window(window.app_handle(), window.label()),
            WindowEvent::Focused(true) => {
                remember_focus(window.app_handle(), window.label());
                update::on_focus(window.app_handle());
            }
            // Files dropped on this window (§24). Tauri's native handler is
            // on, the default; on Windows that is also what keeps HTML5 drop
            // events from the page, and the page has none.
            WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
                open_paths(window.app_handle(), Some(window.label()), paths.clone())
            }
            _ => {}
        })
        .setup(|app| {
            // The roots load before the first window, so a page that asks for
            // its folder at boot finds the record already there.
            app.manage(disk::Disk::load(app.handle()));
            open_workspace_window(app.handle(), MAIN)?;
            // A cold start with a file argument (Windows, Linux: "Open with"
            // while vrtti is closed). Main's page is not ready yet, so the
            // command waits in its queue (§24). macOS never puts a file in
            // argv; it sends RunEvent::Opened below.
            let cwd = std::env::current_dir().unwrap_or_default();
            let paths = paths_from_args(std::env::args_os().skip(1), &cwd);
            if !paths.is_empty() {
                open_paths(app.handle(), Some(MAIN), paths);
            }
            update::init(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the vrtti desktop shell");

    app.run(|app, event| {
        if let tauri::RunEvent::ExitRequested { .. } = &event {
            let _ = app.save_window_state(StateFlags::all());
        }
        // macOS keeps running with no window and comes back from the dock
        // (goose patterns §2). Closing the last window there is not a quit;
        // Cmd+Q is, and it arrives with an exit code.
        #[cfg(target_os = "macos")]
        match event {
            tauri::RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => open_or_focus(app.clone(), MAIN),
            // Finder's Open With, a Dock drop, `open -a vrtti x.md`: the one
            // way a file reaches the app on macOS, cold start included (§24).
            tauri::RunEvent::Opened { urls } => {
                let paths: Vec<PathBuf> = urls.iter().filter_map(|url| url.to_file_path().ok()).collect();
                if !paths.is_empty() {
                    open_paths(app, None, paths);
                }
            }
            _ => {}
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (app, &event);
    });
}

/// Open a workspace window from an event handler. Window creation in a
/// handler deadlocks on Windows (tauri's note on `WebviewWindowBuilder`),
/// so the work moves to the async runtime, from where the builder hops to
/// the main thread by itself. Focus alone is safe anywhere.
fn open_or_focus<R: Runtime>(app: AppHandle<R>, ws: &'static str) {
    if let Some(window) = app.get_webview_window(&label_for(ws)) {
        let _ = window.set_focus();
        return;
    }
    tauri::async_runtime::spawn(async move {
        if let Err(err) = open_workspace_window(&app, ws) {
            eprintln!("[vrtti] could not open {ws}: {err}");
        }
    });
}

/// A workspace id is "main" or a UUID. Anything else is refused before it
/// reaches a URL, a window label, or a JS string literal.
fn valid_workspace_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn label_for(ws: &str) -> String {
    if ws == MAIN {
        MAIN.to_string()
    } else {
        format!("ws-{ws}")
    }
}

fn workspace_of(label: &str) -> &str {
    label.strip_prefix("ws-").unwrap_or(label)
}

/// This machine's hostname for `window.vrttiDesktop.hostname`, shown in the
/// status bar when sync is off or has no device name.
fn machine_hostname() -> String {
    gethostname::gethostname()
        .to_string_lossy()
        .trim()
        .to_string()
}

/// The initialization script that introduces the shell to the page before any
/// page script runs. Written with serde_json so quotes, backslashes, or
/// non-ASCII in a hostname cannot break out of the JS object literal.
fn desktop_marker_js(platform: &str, version: &str, hostname: &str) -> String {
    let desktop = serde_json::json!({
        "platform": platform,
        "version": version,
        "hostname": hostname,
        // This shell has the command disk_reveal. The page comes from the web
        // and can be newer than the shell, so it shows "Open location" only
        // when this says so (app/js/model/capabilities.js, canReveal).
        "reveal": true,
        // This shell has the in-app updater bridge (shell_check_update,
        // shell_install_update, and shell.updateState broadcasts).
        "updater": true,
        // This shell has the native Rust large-file piece-table engine
        // (bigfile_* commands and bigfile.progress events).
        "largeFiles": true,
        // This shell supports bigfile_format and lexLang on bigfile_window.
        "largeFileFormat": true,
        // This shell has disk_open_default, disk_write_bytes, disk_mkdir, and disk_remove_dir.
        "openDefault": true,
        "dirOps": true,
    });
    format!("window.vrttiDesktop = {desktop};\n{}", debug::RECORDER_JS)
}

/// The one window factory (desktop-wrapper-goose-patterns.md §2). A window
/// that already exists for the workspace comes forward instead.
fn open_workspace_window<R: Runtime>(app: &AppHandle<R>, ws: &str) -> tauri::Result<()> {
    if !valid_workspace_id(ws) {
        return Ok(());
    }
    let label = label_for(ws);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.set_focus();
        return Ok(());
    }
    let mut url: tauri::Url = APP_URL.parse().expect("APP_URL is a valid URL");
    if ws != MAIN {
        url.set_query(Some(&format!("ws={ws}")));
    }
    // Runs before any page script, so app/js/model/capabilities.js can read
    // it synchronously at import time. The marker is the page's knowledge of
    // the shell; the two commands in the capability are its way back.
    // The version is package_info's, never CARGO_PKG_VERSION: CI sets it
    // at build time (architecture.md §18) and Cargo.toml stays 0.1.0. The
    // page shows it, so it gets the short form Help > About shows.
    // The hostname lets the status bar name this machine when sync is off.
    let version = app.package_info().version.to_string();
    let marker = desktop_marker_js(
        std::env::consts::OS,
        update::display_version(&version),
        &machine_hostname(),
    );
    WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .title("vrtti")
        .inner_size(1100.0, 760.0)
        // Dark always, whatever the system says: the page has one look, the
        // dark Mariana one. Without a theme, on Windows in dark mode, the
        // dropdowns were dark but the menu bar strip stayed white (user
        // report, 2026-11-20). Tauri hands this theme to muda
        // (init_for_hwnd_with_theme). With Auto, muda paints the strip dark
        // only when Windows also allows dark mode for this window
        // (is_dark_mode_allowed_for_window), which failed; with Dark it
        // always does. On Linux GTK takes its dark variant. macOS has no
        // menu bar in the window.
        .theme(Some(tauri::Theme::Dark))
        .initialization_script(marker)
        // WebKitGTK denies media permission requests by default on Linux; allow microphone
        // capture so File > Record Voice Memo works on Linux as well as Windows and macOS.
        .on_permission_request(|_, kind| match kind {
            PermissionKind::Microphone => PermissionResponse::Allow,
            _ => PermissionResponse::Default,
        })
        // A new page load means a page without listeners until it says so,
        // or until the fallback decides it is an old page that never will.
        .on_page_load(|window, payload| match payload.event() {
            PageLoadEvent::Started => mark_not_ready(window.app_handle(), window.label()),
            PageLoadEvent::Finished => {
                let window = window.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(READY_FALLBACK).await;
                    if is_ready(window.app_handle(), window.label()) {
                        return;
                    }
                    eprintln!("[vrtti] no page_ready from {}: an older page, draining", window.label());
                    for (id, arg) in take_pending(window.app_handle(), window.label()) {
                        eval_command(&window, &id, arg.as_ref());
                    }
                });
            }
        })
        // Spike diagnostics: Ctrl+Shift+I (Cmd+Option+I) opens the console.
        .devtools(true)
        .build()?;
    Ok(())
}

/// Closing a secondary window dissolves its workspace, and a surviving
/// window's page does that (architecture.md §14.4), main first. The last
/// window closing is a quit, and a quit keeps every workspace, so nothing
/// happens then. Main itself is never dissolved.
fn on_close_requested<R: Runtime>(app: &AppHandle<R>, label: &str) {
    let ws = workspace_of(label);
    if ws == MAIN {
        return;
    }
    let survivor = app
        .get_webview_window(MAIN)
        .or_else(|| app.webview_windows().into_iter().find(|(l, _)| l != label).map(|(_, w)| w));
    if let Some(window) = survivor {
        if valid_workspace_id(ws) {
            deliver(app, window.label(), "workspace.dissolve", Some(Value::String(ws.to_string())));
        }
    }
}

/// The paths among a launch's arguments, made absolute. A relative one is
/// taken against the launching process's directory: the second instance's
/// cwd, or ours at a cold start. A `-flag` (macOS once passed `-psn_…`) is
/// not a path; a file whose name starts with a dash arrives absolute from
/// any file manager, so nothing real is lost. Whether a path exists is
/// `open_paths`'s question.
fn paths_from_args<I, S>(args: I, cwd: &Path) -> Vec<PathBuf>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    args.into_iter()
        .map(|arg| PathBuf::from(arg.as_ref()))
        .filter(|path| !path.as_os_str().is_empty())
        .filter(|path| !path.to_string_lossy().starts_with('-'))
        .map(|path| if path.is_absolute() { path } else { cwd.join(path) })
        .collect()
}

/// The one handler for a file that reaches the shell from outside (§24, goose
/// patterns §7): a drop, a second launch, a cold start, macOS's Opened. Each
/// existing file or directory becomes a disk root through the same
/// `register` the pickers use, so a file dropped twice keeps its id and the
/// page reopens its buffer, and the page gets the root as `disk.open`. The
/// queue holds the command while the page boots. `target` is the window the
/// paths arrived at (a drop); without one the window the user used last
/// takes them, else main, opened first when no window exists.
fn open_paths<R: Runtime>(app: &AppHandle<R>, target: Option<&str>, paths: Vec<PathBuf>) {
    let label = match target {
        Some(label) => label.to_string(),
        None => last_focused(app).unwrap_or_else(|| MAIN.to_string()),
    };
    let disk = app.state::<disk::Disk>();
    for path in paths {
        let kind = match std::fs::metadata(&path) {
            Ok(meta) if meta.is_file() => disk::RootKind::File,
            Ok(meta) if meta.is_dir() => disk::RootKind::Directory,
            Ok(_) => {
                eprintln!("[vrtti] not a file or a directory, skipped: {}", path.display());
                continue;
            }
            Err(err) => {
                eprintln!("[vrtti] cannot open {}: {err}", path.display());
                continue;
            }
        };
        let root = match disk.register(kind, path) {
            Ok(root) => root,
            Err(err) => {
                eprintln!("[vrtti] could not register a root: {err}");
                continue;
            }
        };
        match serde_json::to_value(&root) {
            Ok(value) => deliver(app, &label, "disk.open", Some(value)),
            Err(err) => eprintln!("[vrtti] could not encode a root: {err}"),
        }
    }
    // The user acted in Explorer or Finder: the window that took the file
    // comes forward, out of the taskbar if it was minimized. No window at
    // all (macOS after the last close) means main opens, through the async
    // runtime like every window an event handler asks for, and its first
    // `page_ready` drains what waits under its label.
    match app.get_webview_window(&label) {
        Some(window) => {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
        None => open_or_focus(app.clone(), MAIN),
    }
}

/// Hand a command to a window's page as a DOM event, or queue it until the
/// page is ready. The page side is app/js/ui/desktop.js. `arg` is any JSON
/// value; `command_js` writes the literal, so a path with a quote or a
/// backslash in it cannot break out of the script.
pub(crate) fn deliver<R: Runtime>(app: &AppHandle<R>, label: &str, id: &str, arg: Option<Value>) {
    if queue_unless_ready(app, label, id, &arg) {
        return;
    }
    if let Some(window) = app.get_webview_window(label) {
        eval_command(&window, id, arg.as_ref());
    }
}

// The three lock helpers are statement-only on purpose: a guard used in a
// block's tail expression outlives the block's locals in edition 2021, and
// the borrow checker refuses it.

/// True when the command was queued because the page is not ready yet.
fn queue_unless_ready<R: Runtime>(app: &AppHandle<R>, label: &str, id: &str, arg: &Option<Value>) -> bool {
    let state = app.state::<Mutex<Shell>>();
    // A poisoned lock still holds a usable set; nothing here panics halfway.
    let mut shell = state.lock().unwrap_or_else(|err| err.into_inner());
    if shell.ready.contains(label) {
        return false;
    }
    let queue = shell.pending.entry(label.to_string()).or_default();
    queue.push((id.to_string(), arg.clone()));
    true
}

fn remember_focus<R: Runtime>(app: &AppHandle<R>, label: &str) {
    let state = app.state::<Mutex<Shell>>();
    let mut shell = state.lock().unwrap_or_else(|err| err.into_inner());
    shell.focused = Some(label.to_string());
}

/// The window the user used last, if it still exists.
fn last_focused<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    let state = app.state::<Mutex<Shell>>();
    let shell = state.lock().unwrap_or_else(|err| err.into_inner());
    let label = shell.focused.clone();
    drop(shell);
    label.filter(|label| app.get_webview_window(label).is_some())
}

fn is_ready<R: Runtime>(app: &AppHandle<R>, label: &str) -> bool {
    let state = app.state::<Mutex<Shell>>();
    let shell = state.lock().unwrap_or_else(|err| err.into_inner());
    let ready = shell.ready.contains(label);
    ready
}

fn mark_not_ready<R: Runtime>(app: &AppHandle<R>, label: &str) {
    let state = app.state::<Mutex<Shell>>();
    let mut shell = state.lock().unwrap_or_else(|err| err.into_inner());
    shell.ready.remove(label);
    shell.update_ui.remove(label);
}

fn forget_window<R: Runtime>(app: &AppHandle<R>, label: &str) {
    app.state::<bigfile::BigFiles>().close_window(label);
    let state = app.state::<Mutex<Shell>>();
    let mut shell = state.lock().unwrap_or_else(|err| err.into_inner());
    shell.ready.remove(label);
    shell.pending.remove(label);
    shell.builds.remove(label);
    shell.update_ui.remove(label);
    if shell.focused.as_deref() == Some(label) {
        shell.focused = None;
    }
}

/// True when at least one open window reported `updateUi: true` in `page_ready`.
/// Used by src/update.rs to keep shell updates inside the quiet in-app UI
/// instead of opening modal OS dialogs (while keeping the dialog fallback when
/// an older page build is still loaded).
pub(crate) fn has_update_ui<R: Runtime>(app: &AppHandle<R>) -> bool {
    let state = app.state::<Mutex<Shell>>();
    let shell = state.lock().unwrap_or_else(|err| err.into_inner());
    shell
        .update_ui
        .iter()
        .any(|label| app.get_webview_window(label).is_some())
}

/// Forward a command to every open window that opted into the in-app update UI.
pub(crate) fn broadcast_update_ui<R: Runtime>(app: &AppHandle<R>, id: &str, arg: Option<Value>) {
    let labels: Vec<String> = {
        let state = app.state::<Mutex<Shell>>();
        let shell = state.lock().unwrap_or_else(|err| err.into_inner());
        shell.update_ui.iter().cloned().collect()
    };
    for label in labels {
        if let Some(window) = app.get_webview_window(&label) {
            eval_command(&window, id, arg.as_ref());
        }
    }
}

/// Forward a command directly to a single ready window (used by update::sync_window).
pub(crate) fn send_window_command<R: Runtime>(
    window: &WebviewWindow<R>,
    id: &str,
    arg: Option<&Value>,
) {
    eval_command(window, id, arg);
}

/// The build the window's page reported, for Help > About (src/update.rs).
pub(crate) fn page_build<R: Runtime>(app: &AppHandle<R>, label: &str) -> Option<String> {
    let state = app.state::<Mutex<Shell>>();
    let shell = state.lock().unwrap_or_else(|err| err.into_inner());
    let build = shell.builds.get(label).cloned();
    build
}

/// A page build is a short commit id. Anything else is dropped: it only
/// ever reaches a dialog, but a bound keeps a broken page from filling one.
fn valid_build(build: &str) -> bool {
    !build.is_empty()
        && build.len() <= 40
        && build
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_')
}

/// Mark the page ready and return what waited for it.
fn take_pending<R: Runtime>(app: &AppHandle<R>, label: &str) -> Vec<(String, Option<Value>)> {
    let state = app.state::<Mutex<Shell>>();
    let mut shell = state.lock().unwrap_or_else(|err| err.into_inner());
    shell.ready.insert(label.to_string());
    let queued = shell.pending.remove(label).unwrap_or_default();
    queued
}

fn eval_command<R: Runtime>(window: &WebviewWindow<R>, id: &str, arg: Option<&Value>) {
    if let Err(err) = window.eval(command_js(id, arg)) {
        eprintln!("[vrtti] could not forward {id}: {err}");
    }
}

/// The script that raises `vrtti:command` in the page. The detail is written
/// by serde_json, never by hand: JSON is a JS literal (ES2019 made U+2028 and
/// U+2029 legal inside a string, and serde_json escapes every quote,
/// backslash and control character), so a root's path goes through intact.
fn command_js(id: &str, arg: Option<&Value>) -> String {
    let detail = match arg {
        Some(arg) => serde_json::json!({ "id": id, "arg": arg }),
        None => serde_json::json!({ "id": id }),
    };
    format!("window.dispatchEvent(new CustomEvent('vrtti:command', {{ detail: {detail} }}))")
}

/// The page asks to close a window: Ctrl+Shift+W arrives as a keydown on
/// Windows, where menu accelerators do not fire while the webview has focus
/// (architecture.md §15), so the native Close Window item alone was dead
/// there. close() goes through CloseRequested, so the workspace dissolves
/// like on any other close.
#[tauri::command]
async fn close_workspace<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    if !valid_workspace_id(&id) {
        return Err("invalid workspace id".into());
    }
    match app.get_webview_window(&label_for(&id)) {
        Some(window) => window.close().map_err(|err| err.to_string()),
        None => Err("no window for that workspace".into()),
    }
}

/// The page's bridge listens now: drain what waited for this window. `build`
/// is the page's commit id (app/js/version.js), absent from an older page.
/// `update_ui` is true when this page supports the in-app update indicator.
#[tauri::command]
fn page_ready<R: Runtime>(
    window: WebviewWindow<R>,
    build: Option<String>,
    update_ui: Option<bool>,
) -> Result<(), String> {
    let wants_update_ui = update_ui.unwrap_or(false);
    {
        let state = window.app_handle().state::<Mutex<Shell>>();
        let mut shell = state.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(build) = build.filter(|build| valid_build(build)) {
            shell.builds.insert(window.label().to_string(), build);
        }
        if wants_update_ui {
            shell.update_ui.insert(window.label().to_string());
        }
    }
    let queued = take_pending(window.app_handle(), window.label());
    for (id, arg) in queued {
        eval_command(&window, &id, arg.as_ref());
    }
    if wants_update_ui {
        update::sync_window(&window);
    }
    Ok(())
}

/// The page asks for a window: `workspace.new` made the record, this opens
/// it. Also how main reopens every workspace at launch.
///
/// `async` is load-bearing: a synchronous command runs on the main thread,
/// and on Windows the window builder deadlocks there (tauri's own note on
/// `WebviewWindowBuilder::new`). The first build froze both windows exactly
/// like that. An async command runs on the runtime's thread and the builder
/// hops to the main thread by itself.
#[tauri::command]
async fn open_workspace<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    open_workspace_window(&app, &id).map_err(|err| err.to_string())
}

/// A buffer is open in another window: that window comes forward. Async for
/// the same reason as `open_workspace`, although set_focus alone is safe.
#[tauri::command]
async fn focus_workspace<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    if !valid_workspace_id(&id) {
        return Err("invalid workspace id".into());
    }
    match app.get_webview_window(&label_for(&id)) {
        Some(window) => window.set_focus().map_err(|err| err.to_string()),
        None => Err("no window for that workspace".into()),
    }
}

/// View > Word Wrap clicked. muda flips the mark before it sends the event,
/// on every platform, so the item already holds the new state. Every window
/// gets it, not only the focused one: the setting is per device, and a
/// window whose page is not ready yet takes it from its queue.
fn word_wrap_clicked<R: Runtime>(app: &AppHandle<R>) {
    let on = match app.state::<ViewMenu<R>>().word_wrap.is_checked() {
        Ok(on) => on,
        Err(err) => {
            eprintln!("[vrtti] word wrap state unreadable: {err}");
            return;
        }
    };
    for label in app.webview_windows().keys() {
        deliver(app, label, WORD_WRAP, Some(Value::Bool(on)));
    }
}

/// The page's word wrap setting, for the mark on View > Word Wrap. The page
/// sends it at boot and after every change (app/js/ui/desktop.js).
#[tauri::command]
fn set_word_wrap<R: Runtime>(app: AppHandle<R>, on: bool) -> Result<(), String> {
    app.state::<ViewMenu<R>>()
        .word_wrap
        .set_checked(on)
        .map_err(|err| err.to_string())
}

fn build_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let mut file = SubmenuBuilder::new(app, "File");
    for (id, label, accelerator) in CHORDS {
        let item = MenuItemBuilder::with_id(id, label)
            .accelerator(accelerator)
            .build(app)?;
        file = file.item(&item);
        if id == "attach.pick" {
            let record = MenuItemBuilder::with_id(FILE_RECORD_VOICE.0, FILE_RECORD_VOICE.1)
                .build(app)?;
            file = file.item(&record);
        }
    }
    let close_window = MenuItemBuilder::with_id(CLOSE_WINDOW, "Close Window")
        .accelerator("CmdOrCtrl+Shift+W")
        .build(app)?;
    file = file.separator().item(&close_window);
    // macOS quits from the application menu; Windows and Linux expect File > Quit.
    #[cfg(not(target_os = "macos"))]
    let file = file.separator().quit();
    let file = file.build()?;

    let mut menu = MenuBuilder::new(app);
    #[cfg(target_os = "macos")]
    {
        // The first submenu is the application menu on macOS.
        let app_menu = SubmenuBuilder::new(app, "vrtti")
            .about(None)
            .separator()
            .services()
            .separator()
            .hide()
            .hide_others()
            .show_all()
            .separator()
            .quit()
            .build()?;
        menu = menu.item(&app_menu);
    }
    menu = menu.item(&file);
    // Edit: the text transforms a desktop wants on a menu (EDIT_* above).
    let edit = SubmenuBuilder::new(app, "Edit");
    // Without these items WKWebView has no Cmd+C/V/X/A at all: on macOS the
    // edit chords are menu key equivalents, not browser defaults. Windows
    // and Linux get them from the webview itself, and a menu copy there
    // would fight CodeMirror for the keys.
    #[cfg(target_os = "macos")]
    let edit = edit
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .separator();
    let line = page_submenu(app, "Line", &EDIT_LINE)?;
    let case = page_submenu(app, "Convert Case", &EDIT_CASE)?;
    let edit = edit
        .item(&line)
        .item(&case)
        .text(EDIT_SORT.0, EDIT_SORT.1)
        .text(EDIT_FORMAT.0, EDIT_FORMAT.1)
        .build()?;
    menu = menu.item(&edit);
    // View: the editor switches a desktop wants on a menu. `checked(true)` is
    // the page's default, so the mark is right before the page reports; a
    // device that turned wrap off sees it flip within the first second.
    let word_wrap = CheckMenuItemBuilder::with_id(WORD_WRAP, "Word Wrap")
        .checked(true)
        .build(app)?;
    let view = SubmenuBuilder::new(app, "View").item(&word_wrap).build()?;
    app.manage(ViewMenu { word_wrap });
    menu = menu.item(&view);
    // Spike tooling (src/debug.rs). Stays until the shell is past the spike.
    menu = menu.item(&debug::submenu(app)?);
    // Help: Check for updates…, About vrtti (src/update.rs).
    menu = menu.item(&update::submenu(app)?);
    menu.build()
}

/// A submenu of plain items whose ids are page commands.
fn page_submenu<R: Runtime>(
    app: &AppHandle<R>,
    title: &str,
    items: &[(&str, &str)],
) -> tauri::Result<Submenu<R>> {
    let mut menu = SubmenuBuilder::new(app, title);
    for (id, label) in items {
        menu = menu.text(*id, *label);
    }
    menu.build()
}
