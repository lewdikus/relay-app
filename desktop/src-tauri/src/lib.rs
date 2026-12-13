//! Relay for Mac: native macOS desktop shell (Tauri 2) around the local Relay hub.

use serde_json::Value;
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{
    AppHandle, LogicalPosition, Manager, RunEvent, TitleBarStyle, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent, Wry,
};
use tauri_plugin_notification::NotificationExt;

const DEFAULT_URL: &str = "http://127.0.0.1:4181";
const LAUNCH_AGENT_LABEL: &str = "com.relay.orchestrator";

/// Runs in every page before app scripts: marks the window as Relay for Mac and routes
/// outside / target=_blank links to the user's browser via `open_external`.
const INIT: &str = r##"(function () {
  window.__RELAY_MAC__ = true;
  function inv(cmd, args) {
    var f =
      (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) ||
      (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);
    try { return f ? f(cmd, args) : null; } catch (e) { return null; }
  }
  function ext(u) { inv("open_external", { url: u }); }
  document.addEventListener("click", function (e) {
    var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!a) return;
    if (a.hasAttribute("download")) return;
    var u;
    try { u = new URL(a.getAttribute("href"), location.href); } catch (_) { return; }
    if (u.protocol === "javascript:" || u.protocol === "blob:" || u.protocol === "data:") return;
    var outside = u.origin !== location.origin || (u.protocol !== "http:" && u.protocol !== "https:");
    if (outside || a.target === "_blank") {
      e.preventDefault();
      e.stopPropagation();
      ext(u.href);
    }
  }, true);
  window.open = function (u) {
    try { ext(new URL(u, location.href).href); } catch (e) {}
    return null;
  };
})();"##;

fn engine_url() -> String {
    std::env::var("RELAY_URL")
        .unwrap_or_else(|_| DEFAULT_URL.to_string())
        .trim_end_matches('/')
        .to_string()
}

fn engine_up(base: &str) -> bool {
    let ag = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(2))
        .timeout_read(Duration::from_secs(2))
        .build();
    ag.get(&format!("{base}/health"))
        .call()
        .map(|r| r.status() == 200)
        .unwrap_or(false)
}

fn kick_launch_agent() {
    let uid = Command::new("id")
        .arg("-u")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if uid.is_empty() {
        return;
    }
    let domain = format!("gui/{uid}");
    let target = format!("{domain}/{LAUNCH_AGENT_LABEL}");
    let _ = Command::new("launchctl")
        .args(["kickstart", &target])
        .status();
    if let Ok(home) = std::env::var("HOME") {
        let plist = format!("{home}/Library/LaunchAgents/{LAUNCH_AGENT_LABEL}.plist");
        if std::path::Path::new(&plist).is_file() {
            let _ = Command::new("launchctl")
                .args(["bootstrap", &domain, &plist])
                .status();
        }
    }
}

#[tauri::command]
async fn connect(app: AppHandle) -> Result<(), String> {
    let base = engine_url();
    let base_check = base.clone();
    let ready = tauri::async_runtime::spawn_blocking(move || {
        if engine_up(&base_check) {
            return true;
        }
        kick_launch_agent();
        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            if engine_up(&base_check) {
                return true;
            }
            thread::sleep(Duration::from_millis(300));
        }
        false
    })
    .await
    .map_err(|e| e.to_string())?;

    if !ready {
        return Err(format!(
            "Relay isn't responding at {base}. Check that com.relay.orchestrator is running, then try again."
        ));
    }

    let target = Url::parse(&format!("{base}/")).map_err(|e| e.to_string())?;
    if let Some(w) = app.get_webview_window("main") {
        w.navigate(target).map_err(|e| e.to_string())?;
    }
    wake();
    Ok(())
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let allowed = ["http://", "https://", "mailto:", "slack:", "tel:"]
        .iter()
        .any(|p| url.starts_with(p));
    if !allowed {
        return Err("Blocked unsupported link scheme.".into());
    }
    Command::new("open")
        .arg(&url)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

fn allow_navigation(u: &Url) -> bool {
    if u.scheme() == "tauri" || u.scheme() == "about" {
        return true;
    }
    let Ok(base) = Url::parse(&engine_url()) else {
        return false;
    };
    u.scheme() == base.scheme()
        && u.host_str() == base.host_str()
        && u.port_or_known_default() == base.port_or_known_default()
}

// --- Live Needs-you Dock badge + macOS notifications via SSE + fallback poll ---

static WAKE: (Mutex<bool>, Condvar) = (Mutex::new(false), Condvar::new());
static STREAM_LIVE: AtomicBool = AtomicBool::new(false);
const POLL_SECS: u64 = 20;
const POLL_SECS_LIVE: u64 = 90;
const MAX_LINE: usize = 16 * 1024;

fn wake() {
    *WAKE.0.lock().unwrap() = true;
    WAKE.1.notify_all();
}

fn wait_wake(d: Duration) {
    let g = WAKE.0.lock().unwrap();
    let (mut g, _) = WAKE.1.wait_timeout_while(g, d, |w| !*w).unwrap();
    *g = false;
}

fn read_line_capped<R: BufRead>(r: &mut R) -> Option<String> {
    let mut buf = Vec::new();
    let n = r.by_ref().take(MAX_LINE as u64 + 1).read_until(b'\n', &mut buf).ok()?;
    if n == 0 || buf.len() > MAX_LINE || buf.last() != Some(&b'\n') {
        return None;
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

const TRAY_IDLE_BYTES: &[u8] = include_bytes!("../icons/tray.png");
const TRAY_WORKING_BYTES: &[u8] = include_bytes!("../icons/tray-working.png");
const TRAY_ATTENTION_BYTES: &[u8] = include_bytes!("../icons/tray-attention.png");
const TRAY_OFFLINE_BYTES: &[u8] = include_bytes!("../icons/tray-offline.png");

#[derive(Clone, Copy, PartialEq, Eq)]
enum TrayState {
    Idle,
    Working,
    Attention,
    Offline,
}

impl TrayState {
    fn icon_bytes(self) -> &'static [u8] {
        match self {
            TrayState::Idle => TRAY_IDLE_BYTES,
            TrayState::Working => TRAY_WORKING_BYTES,
            TrayState::Attention => TRAY_ATTENTION_BYTES,
            TrayState::Offline => TRAY_OFFLINE_BYTES,
        }
    }
}

struct TrayHandles {
    status_item: MenuItem<Wry>,
    needs_item: MenuItem<Wry>,
}

fn update_tray_status(
    app: &AppHandle,
    handles: &TrayHandles,
    last_state: &mut Option<TrayState>,
    state: TrayState,
    waiting: usize,
    running: usize,
) {
    let summary = match state {
        TrayState::Offline => "Offline".to_string(),
        TrayState::Idle => "Idle".to_string(),
        TrayState::Working => {
            if running == 1 {
                "1 stage running".to_string()
            } else {
                format!("{running} stages running")
            }
        }
        TrayState::Attention => {
            let wait_txt = format!("{waiting} waiting on you");
            if running > 0 {
                format!("{wait_txt} · {running} running")
            } else {
                wait_txt
            }
        }
    };

    let _ = handles.status_item.set_text(format!("Relay · {summary}"));
    let _ = handles.needs_item.set_text(if waiting > 0 {
        format!("Needs You ({waiting})")
    } else {
        "Needs You".to_string()
    });

    if let Some(tray) = app.tray_by_id("relay") {
        let _ = tray.set_tooltip(Some(&format!("Relay — {summary}")));
        if *last_state != Some(state) {
            if let Ok(img) = tauri::image::Image::from_bytes(state.icon_bytes()) {
                let _ = tray.set_icon(Some(img));
                let _ = tray.set_icon_as_template(true);
            }
            *last_state = Some(state);
        }
    }
}

fn stream_events() {
    let base = engine_url();
    let mut tries: u32 = 0;
    loop {
        let ag = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(3))
            .timeout_read(Duration::from_secs(45))
            .build();
        match ag.get(&format!("{base}/api/events")).call() {
            Ok(resp) => {
                tries = 0;
                STREAM_LIVE.store(true, Ordering::SeqCst);
                wake();
                let mut reader = BufReader::new(resp.into_reader());
                while let Some(line) = read_line_capped(&mut reader) {
                    if line.starts_with("data:")
                        && (line.contains("item.updated")
                            || line.contains("project.updated")
                            || line.contains("stage.updated"))
                    {
                        wake();
                    }
                }
            }
            Err(_) => {
                tries = tries.saturating_add(1);
            }
        }
        let was_live = STREAM_LIVE.swap(false, Ordering::SeqCst);
        if was_live {
            wake();
        }
        thread::sleep(Duration::from_secs((1u64 << tries.min(4)).min(20)));
    }
}

fn poll_needs_you(app: AppHandle, handles: TrayHandles) {
    let base = engine_url();
    let mut seen: HashSet<String> = HashSet::new();
    let mut first = true;
    let mut last_tray_state: Option<TrayState> = None;
    loop {
        let secs = if first {
            1
        } else if STREAM_LIVE.load(Ordering::SeqCst) {
            POLL_SECS_LIVE
        } else {
            POLL_SECS
        };
        wait_wake(Duration::from_secs(secs));

        let ag = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(3))
            .timeout_read(Duration::from_secs(5))
            .build();
        let Ok(resp) = ag.get(&format!("{base}/api/items?state=waiting")).call() else {
            update_tray_status(&app, &handles, &mut last_tray_state, TrayState::Offline, 0, 0);
            first = false;
            continue;
        };
        let Ok(v) = resp.into_json::<Value>() else {
            update_tray_status(&app, &handles, &mut last_tray_state, TrayState::Offline, 0, 0);
            first = false;
            continue;
        };
        let items = v["items"].as_array().cloned().unwrap_or_default();

        // Also check active stages & briefs awaiting approval for the menu bar status indicator.
        let mut running_stages: usize = 0;
        let mut brief_reviews: usize = 0;
        if let Ok(pr) = ag.get(&format!("{base}/api/projects")).call() {
            if let Ok(pv) = pr.into_json::<Value>() {
                let projs = pv["projects"]
                    .as_array()
                    .or_else(|| pv.as_array())
                    .cloned()
                    .unwrap_or_default();
                for p in &projs {
                    match p["state"].as_str().unwrap_or("") {
                        "brief_review" => brief_reviews += 1,
                        "planning" => running_stages += 1,
                        _ => {}
                    }
                    if let Some(stages) = p["stages"].as_array() {
                        for s in stages {
                            if s["state"].as_str() == Some("running") {
                                running_stages += 1;
                            }
                        }
                    }
                }
            }
        }

        let waiting_total = items.len() + brief_reviews;
        let next_state = if waiting_total > 0 {
            TrayState::Attention
        } else if running_stages > 0 {
            TrayState::Working
        } else {
            TrayState::Idle
        };
        update_tray_status(
            &app,
            &handles,
            &mut last_tray_state,
            next_state,
            waiting_total,
            running_stages,
        );

        if let Some(w) = app.get_webview_window("main") {
            let count = if waiting_total == 0 {
                None
            } else {
                Some(waiting_total as i64)
            };
            let _ = w.set_badge_count(count);
        }

        let mut now = HashSet::new();
        for it in &items {
            let id = it["id"].as_str().unwrap_or("").to_string();
            if id.is_empty() {
                continue;
            }
            if !first && !seen.contains(&id) {
                let title = it["title"]
                    .as_str()
                    .unwrap_or("Needs your input")
                    .to_string();
                let raw_body = it["body"].as_str().unwrap_or("").trim();
                let body = if raw_body.chars().count() > 140 {
                    format!("{}…", raw_body.chars().take(139).collect::<String>())
                } else {
                    raw_body.to_string()
                };
                let _ = app
                    .notification()
                    .builder()
                    .title(title)
                    .body(body)
                    .show();
            }
            now.insert(id);
        }
        seen = now;
        first = false;
    }
}

// --- Window, menus, and tray ---

fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn eval_js(app: &AppHandle, code: &str) {
    if let Some(w) = app.get_webview_window("main") {
        if !w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false) {
            show(app);
        }
        let _ = w.eval(code);
    }
}

fn on_menu(app: &AppHandle, id: &str) {
    match id {
        "open" => show(app),
        "new" => eval_js(app, "window.RelayMac && window.RelayMac.newProject && window.RelayMac.newProject()"),
        "settings" => eval_js(app, "window.RelayMac && window.RelayMac.navigate && window.RelayMac.navigate('settings')"),
        "projects" => eval_js(app, "window.RelayMac && window.RelayMac.navigate && window.RelayMac.navigate('projects')"),
        "needs" => eval_js(app, "window.RelayMac && window.RelayMac.navigate && window.RelayMac.navigate('needs-you')"),
        "agents" => eval_js(app, "window.RelayMac && window.RelayMac.navigate && window.RelayMac.navigate('agents')"),
        "chat" => eval_js(app, "window.RelayMac && window.RelayMac.navigate && window.RelayMac.navigate('chat')"),
        "search" => eval_js(app, "window.RelayMac && window.RelayMac.search && window.RelayMac.search()"),
        "reload" => eval_js(app, "location.reload()"),
        "quit" => app.exit(0),
        _ => {}
    }
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let sep = || PredefinedMenuItem::separator(app);
    let item = |id: &str, text: &str, accel: Option<&str>| {
        MenuItem::with_id(app, id, text, true, accel)
    };
    let relay = Submenu::with_items(
        app,
        "Relay",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Relay"), None)?,
            &sep()?,
            &item("settings", "Settings…", Some("CmdOrCtrl+,"))?,
            &sep()?,
            &PredefinedMenuItem::hide(app, Some("Hide Relay"))?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &sep()?,
            &item("quit", "Quit Relay", Some("CmdOrCtrl+Q"))?,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &item("new", "New Project", Some("CmdOrCtrl+N"))?,
            &sep()?,
            &PredefinedMenuItem::close_window(app, Some("Close Window"))?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &sep()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &item("search", "Search Projects and Chats", Some("CmdOrCtrl+F"))?,
            &sep()?,
            &item("projects", "Projects", Some("CmdOrCtrl+1"))?,
            &item("needs", "Needs You", Some("CmdOrCtrl+2"))?,
            &item("agents", "Agents", Some("CmdOrCtrl+3"))?,
            &item("chat", "Chat", Some("CmdOrCtrl+4"))?,
            &sep()?,
            &item("reload", "Reload", Some("CmdOrCtrl+R"))?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, Some("Zoom"))?,
            &sep()?,
            &item("open", "Relay", None)?,
        ],
    )?;
    Menu::with_items(app, &[&relay, &file, &edit, &view, &window])
}

fn build_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .visible(true)
        .title("Relay")
        .inner_size(1360.0, 860.0)
        .min_inner_size(960.0, 620.0)
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(LogicalPosition::new(20.0, 24.0))
        .initialization_script(INIT)
        .on_navigation(|u| allow_navigation(u))
        .build()
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![connect, open_external, quit_app])
        .menu(|app| build_menu(app))
        .on_menu_event(|app, ev| on_menu(app, ev.id().as_ref()))
        .setup(|app| {
            build_window(app.handle())?;
            let status_item = MenuItem::with_id(app, "status", "Relay · Connecting…", false, None::<&str>)?;
            let needs_item = MenuItem::with_id(app, "needs", "Needs You", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                app,
                &[
                    &status_item,
                    &PredefinedMenuItem::separator(app)?,
                    &MenuItem::with_id(app, "open", "Open Relay", true, None::<&str>)?,
                    &MenuItem::with_id(app, "new", "New Project", true, None::<&str>)?,
                    &needs_item,
                    &PredefinedMenuItem::separator(app)?,
                    &MenuItem::with_id(app, "quit", "Quit Relay", true, None::<&str>)?,
                ],
            )?;
            TrayIconBuilder::with_id("relay")
                .icon(tauri::image::Image::from_bytes(TRAY_IDLE_BYTES)?)
                .icon_as_template(true)
                .tooltip("Relay")
                .menu(&tray_menu)
                .build(app)?;

            let handle = app.handle().clone();
            let tray_handles = TrayHandles {
                status_item,
                needs_item,
            };
            thread::spawn(move || poll_needs_you(handle, tray_handles));
            thread::spawn(stream_events);
            Ok(())
        })
        .on_window_event(|w, ev| {
            // Closing the window hides Relay to the menu bar; ⌘Q quits.
            if let WindowEvent::CloseRequested { api, .. } = ev {
                if w.label() == "main" {
                    api.prevent_close();
                    let _ = w.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("Relay couldn't start");

    app.run(|app, ev| {
        if let RunEvent::Reopen { .. } = ev {
            show(app);
        }
    });
}
