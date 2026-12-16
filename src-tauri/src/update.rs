//! Shell auto-update (architecture.md §18). A push to main replaces the
//! files on the desktop-latest release; this module is how an installed
//! shell learns about it. Rust owns the updater endpoint, signing key,
//! verification, and installation; the page gets only two zero-argument
//! commands (`shell_check_update`, `shell_install_update`) and receives
//! status updates (`shell.updateState`) so it can show one quiet in-app
//! update button instead of interrupting typing with modal OS dialogs.
//!
//! The endpoint is one manifest per platform key,
//! `latest-{{target}}-{{arch}}.json`, each in the plugin's single-platform
//! format. Not one merged file: the plugin reads one `version` per manifest,
//! so a merged file would send a shell whose platform failed to build after
//! its own old file at every check.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;
use serde_json::json;
use tauri::menu::{MenuItem, MenuItemBuilder, Submenu, SubmenuBuilder};
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogBuilder, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, Updater, UpdaterExt};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

use crate::debug;

const CHECK: &str = "shell.checkUpdates";
/// The page's own update check (app/js/main.js): the service worker looks
/// for a newer page build. The shell and the page update apart
/// (architecture.md §18), so one menu item checks both.
const PAGE_CHECK: &str = "app.update";
/// Delivered to the page when the user clicks "Restart to update…" in the
/// Help menu so the page flushes all windows before calling shell_install_update.
const APP_APPLY_UPDATE: &str = "app.applyUpdate";
/// Delivered to every window that opted into the in-app update UI.
const SHELL_UPDATE_STATE: &str = "shell.updateState";
const ABOUT: &str = "shell.about";

/// Boot is not slowed: the first automatic check waits this long after launch.
const FIRST_CHECK: Duration = Duration::from_secs(10);
/// Wall-clock interval between automatic checks. Evaluated against SystemTime
/// (and rechecked on window focus) so sleeping a laptop does not stretch the
/// wait by the duration of sleep.
const PERIOD: Duration = Duration::from_secs(2 * 60 * 60);
/// Wake interval for the background timer loop.
const SLEEP_TICK: Duration = Duration::from_secs(10 * 60);
/// Minimum interval between download progress broadcasts to the webviews.
const PROGRESS_THROTTLE: Duration = Duration::from_millis(200);

/// Covers the manifest request and the download alike (the plugin puts one
/// timeout on both requests). Long, because the AppImage is 80 MB; a stalled
/// check only keeps the busy flag for this long.
const TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// The env hooks, read once at startup (desktop-wrapper-goose-patterns.md
/// §6). A test of the real shell serves its own signed manifest with the
/// last two.
pub struct Hooks {
    /// `VRTTI_NO_UPDATE` set to anything: no automatic check. Help > Check
    /// for updates… still works.
    pub automatic: bool,
    /// `VRTTI_UPDATE_URL`: replaces the endpoint from tauri.conf.json.
    pub url: Option<String>,
    /// `VRTTI_UPDATE_PUBKEY`: replaces the public key from tauri.conf.json.
    pub pubkey: Option<String>,
}

impl Hooks {
    pub fn from_env() -> Self {
        Self::from_vars(|name| std::env::var(name).ok())
    }

    fn from_vars(var: impl Fn(&str) -> Option<String>) -> Self {
        let set = |name: &str| var(name).filter(|value| !value.trim().is_empty());
        Hooks {
            automatic: set("VRTTI_NO_UPDATE").is_none(),
            url: set("VRTTI_UPDATE_URL"),
            pubkey: set("VRTTI_UPDATE_PUBKEY"),
        }
    }
}

/// A verified download waiting for the user to restart. Keeping the `Update`
/// handle alongside the verified bytes lets Restart install immediately
/// without another network check (even if the device went offline).
struct Pending {
    version: String,
    display: String,
    notes: Option<String>,
    update: Update,
    bytes: Vec<u8>,
}

/// Shell update state broadcast to the page (`shell.updateState`).
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum UpdateStatus {
    Idle,
    Checking {
        manual: bool,
    },
    Downloading {
        version: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        percent: Option<u8>,
        manual: bool,
    },
    Ready {
        version: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        notes: Option<String>,
    },
    Installing {
        version: String,
    },
    UpToDate {
        version: String,
    },
    NotUpdatable {
        reason: String,
    },
    Error {
        message: String,
        manual: bool,
    },
}

struct UpdateMenu<R: Runtime> {
    check: MenuItem<R>,
}

pub struct State {
    hooks: Hooks,
    pending: Mutex<Option<Pending>>,
    status: Mutex<UpdateStatus>,
    last_check: Mutex<Option<SystemTime>>,
    started_at: Instant,
    /// One check/download at a time.
    busy: AtomicBool,
    /// Flipped true if the user triggers a manual check while a background
    /// check or download is already running, so live progress appears right away.
    manual_requested: AtomicBool,
    /// Prevents concurrent installs if the user clicks Restart twice.
    installing: AtomicBool,
}

/// Registers the state and starts the check loop, unless the kill switch is
/// set or this copy cannot replace itself.
pub fn init<R: Runtime>(app: &AppHandle<R>) {
    let hooks = Hooks::from_env();
    let automatic = hooks.automatic;
    app.manage(State {
        hooks,
        pending: Mutex::new(None),
        status: Mutex::new(UpdateStatus::Idle),
        last_check: Mutex::new(None),
        started_at: Instant::now(),
        busy: AtomicBool::new(false),
        manual_requested: AtomicBool::new(false),
        installing: AtomicBool::new(false),
    });
    if !automatic {
        eprintln!("[vrtti update] VRTTI_NO_UPDATE is set: no automatic check");
        return;
    }
    if let Some(reason) = not_updatable() {
        eprintln!("[vrtti update] no automatic check: {reason}");
        return;
    }
    let app = app.clone();
    // A plain thread: the check blocks on the network, and a ten-minute wake
    // tick checking wall-clock SystemTime handles laptop sleep without a runtime.
    std::thread::spawn(move || {
        std::thread::sleep(FIRST_CHECK);
        check(&app, false);
        loop {
            std::thread::sleep(SLEEP_TICK);
            if should_auto_check(&app) {
                check(&app, false);
            }
        }
    });
}

/// Called when a window gains focus: if the periodic wall-clock interval
/// elapsed (for example after waking a laptop from sleep), start a quiet check.
pub fn on_focus<R: Runtime>(app: &AppHandle<R>) {
    if !should_auto_check(app) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || check(&app, false));
}

fn should_auto_check<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Some(state) = app.try_state::<State>() else {
        return false;
    };
    if !state.hooks.automatic || not_updatable().is_some() {
        return false;
    }
    if state.started_at.elapsed() < FIRST_CHECK {
        return false;
    }
    if state.busy.load(Ordering::SeqCst) || state.installing.load(Ordering::SeqCst) {
        return false;
    }
    let last = *state.last_check.lock().unwrap_or_else(|err| err.into_inner());
    match last {
        Some(time) => SystemTime::now().duration_since(time).unwrap_or(Duration::ZERO) >= PERIOD,
        None => false,
    }
}

/// Push the current shell update state to a window that just finished
/// `page_ready` with `updateUi: true`, so newly opened or reloaded windows
/// immediately show any ready update or active download.
pub fn sync_window<R: Runtime>(window: &WebviewWindow<R>) {
    let Some(state) = window.app_handle().try_state::<State>() else {
        return;
    };
    let current = state
        .status
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .clone();
    if matches!(current, UpdateStatus::Idle) {
        return;
    }
    if let Ok(value) = serde_json::to_value(&current) {
        crate::send_window_command(window, SHELL_UPDATE_STATE, Some(&value));
    }
}

/// A version as the user reads it (architecture.md §18). CI numbers a build
/// `YY.M.N`: the month it was published and the count of builds published
/// that month, from zero. The first build of a month shows without its
/// ".0", the way Ubuntu writes 24.04 and then 24.04.1: 26.10.0 is "26.10",
/// 26.10.2 stays 26.10.2. Text only. The updater compares the full semver,
/// and the installers and package lists carry it.
pub fn display_version(version: &str) -> &str {
    match version.strip_suffix(".0") {
        Some(short) if short.matches('.').count() == 1 => short,
        _ => version,
    }
}

pub fn submenu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Submenu<R>> {
    let check_item = MenuItemBuilder::with_id(CHECK, "Check for updates…").build(app)?;
    app.manage(UpdateMenu {
        check: check_item.clone(),
    });
    SubmenuBuilder::new(app, "Help")
        .item(&check_item)
        .separator()
        .text(ABOUT, "About vrtti")
        .build()
}

fn set_menu_ready<R: Runtime>(app: &AppHandle<R>, version: Option<&str>) {
    let Some(menu) = app.try_state::<UpdateMenu<R>>() else {
        return;
    };
    let label = match version {
        Some(ver) => format!("Restart to update ({ver})…"),
        None => "Check for updates…".to_string(),
    };
    let _ = menu.check.set_text(label);
}

fn publish<R: Runtime>(app: &AppHandle<R>, next: UpdateStatus) {
    if let Some(state) = app.try_state::<State>() {
        *state.status.lock().unwrap_or_else(|err| err.into_inner()) = next.clone();
    }
    if let Ok(value) = serde_json::to_value(&next) {
        crate::broadcast_update_ui(app, SHELL_UPDATE_STATE, Some(value));
    }
}

/// Trigger a manual shell update check from the page (Settings > App or
/// Command Palette). Zero arguments: the page cannot override the endpoint
/// or signing key.
#[tauri::command]
pub fn shell_check_update<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    std::thread::spawn(move || check(&app, true));
    Ok(())
}

/// Install the verified pending shell update and relaunch. The page flushes
/// unsaved edits across all windows before invoking this command.
#[tauri::command]
pub async fn shell_install_update<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let app_for_task = app.clone();
    tauri::async_runtime::spawn_blocking(move || install_pending(&app_for_task))
        .await
        .map_err(|err| format!("install task failed: {err}"))?
}

/// Returns true when `id` was one of ours. Both items leave the main thread
/// at once: a dialog waited for on the main thread freezes the app
/// (tauri-plugin-dialog's note on `blocking_show`).
pub fn handle<R: Runtime>(app: &AppHandle<R>, id: &str) -> bool {
    let app = app.clone();
    match id {
        CHECK => {
            let has_pending = app
                .try_state::<State>()
                .map(|s| s.pending.lock().unwrap_or_else(|e| e.into_inner()).is_some())
                .unwrap_or(false);
            if has_pending {
                if crate::has_update_ui(&app) {
                    if let Some(window) = debug::target_window(&app) {
                        crate::deliver(&app, window.label(), APP_APPLY_UPDATE, None);
                    }
                } else {
                    std::thread::spawn(move || offer_legacy_pending(&app));
                }
            } else {
                // Tell the focused page to check its own build too. Passing
                // `{ source: "shell-menu" }` lets the new page skip calling
                // shell_check_update twice while an older page treats any
                // non-function arg identically to None.
                if let Some(window) = debug::target_window(&app) {
                    crate::deliver(
                        &app,
                        window.label(),
                        PAGE_CHECK,
                        Some(json!({ "source": "shell-menu" })),
                    );
                }
                std::thread::spawn(move || check(&app, true));
            }
        }
        ABOUT => {
            std::thread::spawn(move || about(&app));
        }
        _ => return false,
    }
    true
}

/// Why this copy cannot replace itself, or None when it can. The automatic
/// check stays off for such a copy; the menu item explains.
fn not_updatable() -> Option<&'static str> {
    #[cfg(windows)]
    {
        // The NSIS installer writes uninstall.exe next to the app
        // (tauri-bundler's installer.nsi). A bare vrtti.exe in a folder has
        // none: the updater would install a second copy elsewhere and this
        // one would ask again at every check.
        let installed = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(installed_beside))
            .unwrap_or(false);
        if !installed {
            return Some(
                "This copy is not installed, so it cannot update itself. \
                 Install vrtti-setup.exe once and run vrtti from the Start menu.",
            );
        }
    }
    #[cfg(target_os = "linux")]
    {
        // The plugin replaces the file named by APPIMAGE. Run as the bare
        // binary or from the deb, it would write the AppImage over the
        // executable instead.
        if std::env::var_os("APPIMAGE").is_none() {
            return Some(
                "This copy is not the AppImage, so it cannot update itself. \
                 The AppImage replaces itself; the deb and the bare binary do not.",
            );
        }
    }
    None
}

/// True when `dir` holds the NSIS uninstaller, which only an installed copy has.
#[cfg_attr(not(windows), allow(dead_code))]
fn installed_beside(dir: &std::path::Path) -> bool {
    dir.join("uninstall.exe").exists()
}

fn promote_active_status<R: Runtime>(app: &AppHandle<R>, state: &State) {
    let next = {
        let guard = state.status.lock().unwrap_or_else(|err| err.into_inner());
        match &*guard {
            UpdateStatus::Checking { .. } => Some(UpdateStatus::Checking { manual: true }),
            UpdateStatus::Downloading {
                version, percent, ..
            } => Some(UpdateStatus::Downloading {
                version: version.clone(),
                percent: *percent,
                manual: true,
            }),
            _ => None,
        }
    };
    if let Some(status) = next {
        publish(app, status);
    }
}

fn check<R: Runtime>(app: &AppHandle<R>, manual: bool) {
    let state = app.state::<State>();
    if state.installing.load(Ordering::SeqCst) {
        return;
    }
    if manual {
        state.manual_requested.store(true, Ordering::SeqCst);
    }
    if state.busy.swap(true, Ordering::SeqCst) {
        if manual {
            promote_active_status(app, &state);
        }
        eprintln!("[vrtti update] a check is already running");
        return;
    }
    run_check(app, &state, manual);
    state.manual_requested.store(false, Ordering::SeqCst);
    state.busy.store(false, Ordering::SeqCst);
}

fn pending_ready_status(state: &State) -> Option<UpdateStatus> {
    let guard = state.pending.lock().unwrap_or_else(|err| err.into_inner());
    guard.as_ref().map(|p| UpdateStatus::Ready {
        version: p.display.clone(),
        notes: p.notes.clone(),
    })
}

/// One check. Every background failure is one log line and stays silent;
/// manual checks report status to the in-app UI (or legacy dialog if an older
/// page build is still loaded).
fn run_check<R: Runtime>(app: &AppHandle<R>, state: &State, manual: bool) {
    *state.last_check.lock().unwrap_or_else(|err| err.into_inner()) = Some(SystemTime::now());
    let is_manual = || manual || state.manual_requested.load(Ordering::SeqCst);
    let current = app.package_info().version.to_string();

    if let Some(reason) = not_updatable() {
        if is_manual() {
            if crate::has_update_ui(app) {
                publish(
                    app,
                    UpdateStatus::NotUpdatable {
                        reason: reason.to_string(),
                    },
                );
            } else {
                say(app, "Check for updates", reason);
            }
        }
        return;
    }

    // Keep an already-ready update button visible during a quiet periodic
    // re-check so the status bar never flickers.
    let had_pending = pending_ready_status(state);
    if had_pending.is_none() || is_manual() {
        publish(
            app,
            UpdateStatus::Checking {
                manual: is_manual(),
            },
        );
    }

    let checked = updater(app, &state.hooks).and_then(|updater| {
        tauri::async_runtime::block_on(updater.check()).map_err(|err| err.to_string())
    });
    let update = match checked {
        Ok(Some(update)) => update,
        Ok(None) => {
            eprintln!("[vrtti update] {current} is up to date");
            *state.pending.lock().unwrap_or_else(|err| err.into_inner()) = None;
            set_menu_ready(app, None);
            if is_manual() {
                if crate::has_update_ui(app) {
                    publish(
                        app,
                        UpdateStatus::UpToDate {
                            version: display_version(&current).to_string(),
                        },
                    );
                } else {
                    say(
                        app,
                        "Check for updates",
                        &format!(
                            "The vrtti app {} is up to date.\nThe page checks its own build and shows the result in the status bar.",
                            display_version(&current)
                        ),
                    );
                }
            } else {
                publish(app, UpdateStatus::Idle);
            }
            return;
        }
        Err(err) => {
            eprintln!("[vrtti update] check failed: {err}");
            if let Some(ready) = had_pending {
                publish(app, ready);
            } else if is_manual() {
                if crate::has_update_ui(app) {
                    publish(
                        app,
                        UpdateStatus::Error {
                            message: err,
                            manual: true,
                        },
                    );
                } else {
                    say(
                        app,
                        "Check for updates",
                        &format!("Could not check for updates.\n{err}"),
                    );
                }
            } else {
                publish(app, UpdateStatus::Idle);
            }
            return;
        }
    };

    eprintln!(
        "[vrtti update] {} is available, running {current}",
        update.version
    );

    let display = display_version(&update.version).to_string();
    let notes = update.body.clone().filter(|text| !text.trim().is_empty());

    // Already downloaded this exact version earlier in the session: keep it
    // without downloading again.
    {
        let mut guard = state.pending.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(existing) = guard.as_mut() {
            if existing.version == update.version {
                existing.update = update;
                let ready = UpdateStatus::Ready {
                    version: existing.display.clone(),
                    notes: existing.notes.clone(),
                };
                drop(guard);
                set_menu_ready(app, Some(&display));
                publish(app, ready);
                if !crate::has_update_ui(app) {
                    offer_legacy_pending(app);
                }
                return;
            }
        }
    }

    publish(
        app,
        UpdateStatus::Downloading {
            version: display.clone(),
            percent: None,
            manual: is_manual(),
        },
    );

    let mut downloaded: u64 = 0;
    let mut last_percent: Option<u8> = None;
    let mut last_emit = Instant::now() - PROGRESS_THROTTLE;
    let download_app = app.clone();
    let download_display = display.clone();

    // The signature is verified inside download(); a bad one is an Err.
    let result = tauri::async_runtime::block_on(update.download(
        |chunk_len, content_len| {
            downloaded = downloaded.saturating_add(chunk_len as u64);
            let percent = content_len
                .filter(|&total| total > 0)
                .map(|total| ((downloaded.saturating_mul(100) / total).min(100)) as u8);
            let changed = percent != last_percent;
            let done = percent == Some(100);
            if changed && (done || last_percent.is_none() || last_emit.elapsed() >= PROGRESS_THROTTLE)
            {
                last_percent = percent;
                last_emit = Instant::now();
                let show_manual = manual || state.manual_requested.load(Ordering::SeqCst);
                publish(
                    &download_app,
                    UpdateStatus::Downloading {
                        version: download_display.clone(),
                        percent,
                        manual: show_manual,
                    },
                );
            }
        },
        || {},
    ));

    let bytes = match result {
        Ok(bytes) => bytes,
        Err(err) => {
            eprintln!("[vrtti update] download of {} failed: {err}", update.version);
            if let Some(ready) = pending_ready_status(state) {
                publish(app, ready);
            } else if is_manual() {
                if crate::has_update_ui(app) {
                    publish(
                        app,
                        UpdateStatus::Error {
                            message: format!("Could not download vrtti {display}.\n{err}"),
                            manual: true,
                        },
                    );
                } else {
                    say(
                        app,
                        "Check for updates",
                        &format!("Could not download vrtti {display}.\n{err}"),
                    );
                }
            } else {
                publish(app, UpdateStatus::Idle);
            }
            return;
        }
    };

    {
        let mut guard = state.pending.lock().unwrap_or_else(|err| err.into_inner());
        *guard = Some(Pending {
            version: update.version.clone(),
            display: display.clone(),
            notes: notes.clone(),
            update,
            bytes,
        });
    }
    set_menu_ready(app, Some(&display));
    publish(
        app,
        UpdateStatus::Ready {
            version: display,
            notes,
        },
    );

    // Fallback when only an older page build (without the quiet status bar
    // update button) is loaded: ask through the native dialog as before.
    if !crate::has_update_ui(app) {
        offer_legacy_pending(app);
    }
}

/// The plugin's updater with the env hooks applied.
fn updater<R: Runtime>(app: &AppHandle<R>, hooks: &Hooks) -> Result<Updater, String> {
    let mut builder = app.updater_builder().timeout(TIMEOUT);
    if let Some(url) = &hooks.url {
        let url = tauri::Url::parse(url).map_err(|err| format!("VRTTI_UPDATE_URL: {err}"))?;
        builder = builder.endpoints(vec![url]).map_err(|err| err.to_string())?;
    }
    if let Some(pubkey) = &hooks.pubkey {
        builder = builder.pubkey(pubkey.clone());
    }
    builder.build().map_err(|err| err.to_string())
}

fn install_pending<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let state = app.state::<State>();
    if state.installing.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let pending = state
        .pending
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .take();
    let Some(pending) = pending else {
        state.installing.store(false, Ordering::SeqCst);
        return Err("No downloaded update is ready.".into());
    };

    publish(
        app,
        UpdateStatus::Installing {
            version: pending.display.clone(),
        },
    );

    // Window bounds first: on Windows install() hands over to the installer
    // and exits this process itself, before any RunEvent.
    let _ = app.save_window_state(StateFlags::all());
    if let Err(err) = pending.update.install(&pending.bytes) {
        eprintln!(
            "[vrtti update] install of {} failed: {err}",
            pending.version
        );
        let display = pending.display.clone();
        let ready = UpdateStatus::Ready {
            version: pending.display.clone(),
            notes: pending.notes.clone(),
        };
        // Restore pending so the user can retry without downloading again.
        *state.pending.lock().unwrap_or_else(|err| err.into_inner()) = Some(pending);
        state.installing.store(false, Ordering::SeqCst);
        publish(app, ready);
        return Err(format!("Could not install vrtti {display}.\n{err}"));
    }

    // Linux and macOS: the file is replaced, the running process is the old
    // one until it relaunches. Never reached on Windows.
    app.restart();
}

/// Legacy modal dialog used only when no open window supports the in-app UI.
fn offer_legacy_pending<R: Runtime>(app: &AppHandle<R>) {
    let display = {
        let state = app.state::<State>();
        let guard = state.pending.lock().unwrap_or_else(|err| err.into_inner());
        match guard.as_ref() {
            Some(pending) => pending.display.clone(),
            None => return,
        }
    };
    let restart = ask(
        app,
        "Update ready",
        &format!("vrtti {display} is ready. Restart now?"),
        "Restart now",
        "Later",
    );
    if !restart {
        eprintln!("[vrtti update] later: {display} stays downloaded");
        return;
    }
    if let Err(err) = install_pending(app) {
        say(app, "Update failed", &err);
    }
}

fn about<R: Runtime>(app: &AppHandle<R>) {
    let info = app.package_info();
    let mut text = format!(
        "vrtti {}\n{} {}",
        display_version(&info.version.to_string()),
        std::env::consts::OS,
        std::env::consts::ARCH
    );
    // The page reports its build with page_ready (app/js/ui/desktop.js); an
    // older page reports none and the line is absent.
    let build = debug::target_window(app).and_then(|window| crate::page_build(app, window.label()));
    if let Some(build) = build {
        text.push_str(&format!("\npage build {build}"));
    }
    say(app, "About vrtti", &text);
}

/// A dialog modal to the focused window, so it cannot end up behind it.
fn dialog<R: Runtime>(app: &AppHandle<R>, title: &str, text: &str) -> MessageDialogBuilder<R> {
    let mut builder = app
        .dialog()
        .message(text)
        .title(title)
        .kind(MessageDialogKind::Info);
    if let Some(window) = debug::target_window(app) {
        builder = builder.parent(&window);
    }
    builder
}

fn say<R: Runtime>(app: &AppHandle<R>, title: &str, text: &str) {
    ask_buttons(dialog(app, title, text));
}

/// True for the first button. Same shape as the pickers in disk.rs: the
/// callback API plus our own channel, so a dialog the OS never opened
/// answers "no" instead of panicking inside the plugin's blocking variant.
fn ask<R: Runtime>(app: &AppHandle<R>, title: &str, text: &str, yes: &str, no: &str) -> bool {
    ask_buttons(
        dialog(app, title, text).buttons(MessageDialogButtons::OkCancelCustom(
            yes.into(),
            no.into(),
        )),
    )
}

fn ask_buttons<R: Runtime>(builder: MessageDialogBuilder<R>) -> bool {
    let (tx, rx) = mpsc::channel();
    builder.show(move |answer| {
        let _ = tx.send(answer);
    });
    rx.recv().unwrap_or(false)
}
