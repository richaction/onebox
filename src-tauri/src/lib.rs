mod ai;
mod ai_network;
mod attachments;
mod browser;
#[cfg(target_os = "macos")]
mod clipboard;
mod convert;
mod development;
mod fs;
mod export;
mod markdown;
mod md_images;
mod pdf;
mod staging;
mod web_preview;
mod web_page;
mod workspace;
mod workspace_links;

#[cfg(target_os = "macos")]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};

#[cfg(desktop)]
use tauri::Manager;

#[cfg(target_os = "macos")]
use tauri::{
    menu::{Menu, MenuItem, MenuItemKind},
    AppHandle,
};

#[cfg(target_os = "macos")]
const QUIT: &str = "onebox-quit";

/// With the side browser the editor's web view is a child view (Tauri's `unstable` multi-webview),
/// and wry then never makes it the first responder: after the window activates, or once the side
/// browser hides, AppKit can leave keyboard focus on the window's empty content view, so keys and
/// ⌘Z reach nothing until a click. Give focus to the editor unless a web view already has it.
pub(crate) fn focus_editor_if_unfocused(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    if let Some(editor) = app.get_webview("main") {
        let _ = editor.with_webview(|webview| {
            use objc2::ClassType;
            use objc2_app_kit::{NSView, NSWindow};
            use objc2_foundation::NSObjectProtocol;
            use objc2_web_kit::WKWebView;
            let Some(window) = (unsafe { webview.ns_window().cast::<NSWindow>().as_ref() }) else { return };
            let Some(view) = (unsafe { webview.inner().cast::<NSView>().as_ref() }) else { return };
            // A web view's focus is the WKWebView itself or one of its inner views.
            let mut responder = window.firstResponder().and_then(|r| r.downcast::<NSView>().ok());
            while let Some(current) = responder {
                if current.isKindOfClass(WKWebView::class()) {
                    return;
                }
                // SAFETY: read on the main thread inside `with_webview`, while the window is alive.
                responder = unsafe { current.superview() };
            }
            window.makeFirstResponder(Some(view));
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[tauri::command]
async fn title_bar_button_center(window: tauri::WebviewWindow) -> Option<f64> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSView, NSWindow, NSWindowButton};
        use objc2_foundation::NSPoint;

        let (send, receive) = tokio::sync::oneshot::channel();
        window
            .with_webview(move |webview| {
                // Both handles are borrowed for the duration of the main-thread callback.
                let center = (|| {
                    let window = unsafe { webview.ns_window().cast::<NSWindow>().as_ref()? };
                    let view = unsafe { webview.inner().cast::<NSView>().as_ref()? };
                    let button = window.standardWindowButton(NSWindowButton::CloseButton)?;
                    if button.isHiddenOrHasHiddenAncestor() {
                        return None;
                    }
                    let bounds = button.bounds();
                    let midpoint = NSPoint::new(
                        bounds.origin.x + bounds.size.width / 2.0,
                        bounds.origin.y + bounds.size.height / 2.0,
                    );
                    let point = button.convertPoint_toView(midpoint, Some(view));
                    let bounds = view.bounds();
                    let y = point.y - bounds.origin.y;
                    Some(if view.isFlipped() { y } else { bounds.size.height - y })
                })();
                let _ = send.send(center);
            })
            .ok()?;
        receive.await.ok().flatten()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        None
    }
}

#[cfg(target_os = "macos")]
fn editor_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    // Tauri's first submenu ends with the native Quit action. Route Quit through
    // CloseRequested so the webview can finish saving before the process exits.
    if let Some(MenuItemKind::Submenu(group)) = menu.items()?.first() {
        if let Some(native_quit) = group.items()?.last() {
            group.remove(native_quit)?;
            group.append(&MenuItem::with_id(
                app,
                QUIT,
                format!("Quit {}", app.package_info().name),
                true,
                Some("CmdOrCtrl+Q"),
            )?)?;
        }
    }
    Ok(menu)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));

    #[cfg(any(windows, target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_clipboard_manager::init());

    let builder = builder
        .manage(std::sync::Mutex::new(markdown::PendingDocument::default()))
        .manage(workspace::HoveredPaths::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(drag) = event {
                window.state::<workspace::HoveredPaths>().update(drag);
            }
            if let tauri::WindowEvent::Focused(true) = event {
                focus_editor_if_unfocused(window.app_handle());
            }
        })
        // With child web views (the side browser) Tauri reports drags per web view instead of per
        // window. Only the editor's own view counts: a drop on the side browser is the page's.
        .on_webview_event(|webview, event| {
            if let tauri::WebviewEvent::DragDrop(drag) = event {
                if webview.label() == "main" {
                    webview.state::<workspace::HoveredPaths>().update(drag);
                    // tauri-plugin-fs scopes dropped paths only for window drag events; grant
                    // them the same way for the editor's web view.
                    if let tauri::DragDropEvent::Drop { paths, .. } = drag {
                        use tauri_plugin_fs::FsExt;
                        let scope = webview.fs_scope();
                        for path in paths {
                            let _ = if path.is_file() { scope.allow_file(path) } else { scope.allow_directory(path, true) };
                        }
                    }
                }
            }
        })
        .manage(ai::Ai::default())
        .manage(attachments::MediaJobs::default())
        .manage(staging::Staging::default())
        .manage(browser::Browser::default())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            title_bar_button_center,
            ai::ai_account,
            ai::ai_usage,
            ai::ai_models,
            ai::ai_login,
            ai::ai_cancel_login,
            ai::ai_logout,
            ai::ai_new_thread,
            ai::ai_start_turn,
            ai::ai_stop_turn,
            ai::ai_close_thread,
            development::remember_document,
            development::restore_document,
            development::focus_window,
            export::export_markdown,
            export::copy_wechat_article,
            fs::read_text,
            fs::write_text,
            fs::write_document,
            fs::document_version,
            markdown::open_document,
            markdown::document_batch,
            markdown::release_document,
            attachments::import_attachment,
            attachments::import_video,
            attachments::download_video,
            attachments::download_images,
            attachments::download_x_article,
            attachments::x_post_photos,
            attachments::cancel_media_import,
            staging::stage_images,
            staging::retry_staged,
            staging::commit_staged,
            staging::discard_staged,
            attachments::video_asset_path,
            attachments::import_inline_attachment,
            attachments::check_image_budget,
            attachments::read_image,
            attachments::copy_image_to_clipboard,
            attachments::copy_media_to_clipboard,
            attachments::image_version,
            attachments::open_relative_attachment,
            attachments::resolve_relative_preview,
            attachments::open_web_link,
            web_preview::web_link_preview,
            browser::browser_open,
            browser::browser_bounds,
            browser::browser_visible,
            browser::browser_history,
            browser::browser_reload,
            browser::browser_close,
            attachments::plan_document_transfer,
            attachments::transfer_document,
            workspace::select_workspace_root,
            workspace::rename_workspace_root,
            workspace::update_workspace_folder,
            workspace::dropped_workspace_directories,
            workspace::open_demo_workspace,
            workspace::restore_workspace_root,
            workspace::clear_workspace_root,
            workspace::create_workspace_entry,
            workspace::trash_workspace_entry,
            workspace::open_workspace_attachment,
            workspace::reveal_workspace_location,
            workspace::workspace_file_applications,
            workspace::import_workspace_files,
            workspace::copy_workspace_file_to_clipboard,
            workspace::paste_workspace_clipboard,
            workspace::workspace_preview,
            workspace::workspace_entries,
            workspace::rename_workspace_entry,
            workspace::copy_workspace_file,
            workspace::move_workspace_entry
        ]);

    #[cfg(target_os = "macos")]
    let builder = builder.menu(editor_menu).on_menu_event(|app, event| {
        if event.id() == QUIT {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.close();
            }
        }
    });

    #[cfg(target_os = "macos")]
    let builder = builder.on_tray_icon_event(|app, event| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = event
        {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
    });

    builder
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
