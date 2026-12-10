//! The side browser: a system web view (WKWebView on macOS) embedded in the main window beside
//! the document. It shows remote pages only. Tauri refuses IPC from remote origins and the view
//! has no capability, so pages cannot reach Onebox's commands, files or documents.

use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Url, Webview, WebviewUrl};

const LABEL: &str = "browser";
const EVENT: &str = "onebox-browser";
/// Keeps the side browser's cookies and storage apart from the app's own web view (macOS 14+).
#[cfg(target_os = "macos")]
const DATA_STORE: [u8; 16] = *b"onebox-browser-1";

#[derive(Default)]
pub struct Browser(Mutex<Option<Webview>>);

#[derive(Clone, Copy, Deserialize)]
pub struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Bounds {
    fn rect(self) -> Rect {
        Rect {
            position: LogicalPosition::new(self.x, self.y).into(),
            size: LogicalSize::new(self.width.max(1.0), self.height.max(1.0)).into(),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum BrowserEvent {
    Loading { url: String },
    Loaded { url: String },
    Title { title: String },
}

/// Pages may go anywhere on the web, but not to Onebox's own pages, which carry local privileges.
fn web_address(url: &Url, app: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host().is_some()
        && !(url.scheme() == app.scheme() && url.host() == app.host() && url.port_or_known_default() == app.port_or_known_default())
}

fn parse(href: &str) -> Result<Url, String> {
    let url = Url::parse(href.trim()).map_err(|_| "网址无效。".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return Err("侧栏只能打开 http 或 https 网址。".into());
    }
    Ok(url)
}

/// Mail, phone and other non-web links go to the system; downloads go to the default browser.
fn hand_to_system(url: &Url) {
    let target = url.to_string();
    std::thread::spawn(move || {
        let _ = open::that(target);
    });
}

fn emit(app: &AppHandle, event: BrowserEvent) {
    let _ = app.emit_to("main", EVENT, event);
}

fn current(app: &AppHandle) -> Option<Webview> {
    app.state::<Browser>().0.lock().ok()?.clone()
}

fn build(app: &AppHandle, url: Url, bounds: Bounds) -> Result<Webview, String> {
    let window = app.get_window("main").ok_or("找不到主窗口。")?;
    let own = app.config().build.dev_url.clone()
        .unwrap_or_else(|| Url::parse("tauri://localhost").expect("static URL"));
    let navigation_origin = own.clone();
    let opened = app.clone();
    let loads = app.clone();
    let titles = app.clone();
    let builder = WebviewBuilder::new(LABEL, WebviewUrl::External(url))
        .on_navigation(move |url| {
            if web_address(url, &navigation_origin) { return true }
            if !matches!(url.scheme(), "http" | "https" | "about" | "blob" | "data") { hand_to_system(url) }
            matches!(url.scheme(), "about" | "blob" | "data")
        })
        // Links meant for a new window open in place: the side browser has a single page.
        .on_new_window(move |url, _features| {
            if web_address(&url, &own) {
                if let Some(view) = current(&opened) {
                    tauri::async_runtime::spawn(async move { let _ = view.navigate(url); });
                }
            } else if !matches!(url.scheme(), "about" | "blob" | "data") {
                hand_to_system(&url);
            }
            NewWindowResponse::Deny
        })
        .on_download(|_view, event| {
            if let DownloadEvent::Requested { url, .. } = event { hand_to_system(&url) }
            false
        })
        .on_page_load(move |_view, payload| {
            let url = payload.url().to_string();
            emit(&loads, match payload.event() {
                PageLoadEvent::Started => BrowserEvent::Loading { url },
                PageLoadEvent::Finished => BrowserEvent::Loaded { url },
            });
        })
        .on_document_title_changed(move |_view, title| emit(&titles, BrowserEvent::Title { title }));
    #[cfg(target_os = "macos")]
    let builder = builder.data_store_identifier(DATA_STORE);
    let rect = bounds.rect();
    window.add_child(builder, rect.position, rect.size).map_err(|e| format!("无法打开侧栏浏览器。{e}"))
}

#[tauri::command]
pub async fn browser_open(app: AppHandle, url: String, bounds: Bounds) -> Result<(), String> {
    let url = parse(&url)?;
    if let Some(view) = current(&app) {
        view.set_bounds(bounds.rect()).map_err(|e| e.to_string())?;
        view.show().map_err(|e| e.to_string())?;
        return view.navigate(url).map_err(|e| e.to_string());
    }
    let view = build(&app, url, bounds)?;
    *app.state::<Browser>().0.lock().map_err(|e| e.to_string())? = Some(view);
    Ok(())
}

#[tauri::command]
pub async fn browser_bounds(app: AppHandle, bounds: Bounds) -> Result<(), String> {
    match current(&app) {
        Some(view) => view.set_bounds(bounds.rect()).map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// Hidden, not destroyed: reopening keeps the page and its history.
#[tauri::command]
pub async fn browser_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    match current(&app) {
        Some(view) if visible => view.show().map_err(|e| e.to_string()),
        Some(view) => {
            view.hide().map_err(|e| e.to_string())?;
            // Typing in the page left focus on it; hidden, it hands focus back to the editor.
            crate::focus_editor_if_unfocused(&app);
            Ok(())
        }
        None => Ok(()),
    }
}

#[tauri::command]
pub async fn browser_history(app: AppHandle, step: i8) -> Result<(), String> {
    match current(&app) {
        Some(view) if step != 0 => view.eval(format!("history.go({})", step.signum())).map_err(|e| e.to_string()),
        _ => Ok(()),
    }
}

#[tauri::command]
pub async fn browser_reload(app: AppHandle) -> Result<(), String> {
    match current(&app) {
        Some(view) => view.reload().map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

#[tauri::command]
pub async fn browser_close(app: AppHandle) -> Result<(), String> {
    let view = app.state::<Browser>().0.lock().map_err(|e| e.to_string())?.take();
    match view {
        Some(view) => {
            view.close().map_err(|e| e.to_string())?;
            crate::focus_editor_if_unfocused(&app);
            Ok(())
        }
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_pages_on_the_web_and_away_from_onebox() {
        let dev = Url::parse("http://localhost:1420").unwrap();
        let web = |href: &str| web_address(&Url::parse(href).unwrap(), &dev);
        assert!(web("https://nsh.dev/"));
        assert!(web("http://localhost:3000/"));
        assert!(!web("http://localhost:1420/index.html"));
        assert!(!web("tauri://localhost/"));
        assert!(!web("file:///etc/passwd"));
        assert!(!web("mailto:someone@example.com"));
        let packaged = Url::parse("tauri://localhost").unwrap();
        assert!(web_address(&Url::parse("http://localhost:1420/").unwrap(), &packaged));
    }

    #[test]
    fn opens_only_web_addresses() {
        assert!(parse(" https://nsh.dev/ ").is_ok());
        assert!(parse("file:///etc/passwd").is_err());
        assert!(parse("javascript:alert(1)").is_err());
        assert!(parse("nsh.dev").is_err());
    }
}
