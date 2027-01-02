mod ai;
mod ai_network;
mod app_update;
mod attachments;
mod browser;
#[cfg(target_os = "macos")]
mod clipboard;
mod convert;
mod development;
mod document_updates;
mod fs;
mod export;
mod feed_search;
mod knowledge;
mod markdown;
mod md_images;
mod news_backup;
mod news_store;
mod pdf;
mod facts;
mod vault;
mod reader;
mod reader_sync;
mod research;
mod source_relevance;
mod source_store;
mod staging;
mod subtitle_plugins;
mod thumbnail;
mod subtitles;
mod web_preview;
mod web_page;
#[cfg(target_os = "macos")]
mod web_search_menu;
mod window_drag;
mod window_glide;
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

/// Moves the window's left edge and changes its width in one step, in physical pixels.
/// As two steps, the right edge trembles while a side panel slides open.
#[tauri::command]
fn place_window(window: tauri::WebviewWindow, x: i32, width: u32) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let scale = window.scale_factor().map_err(|e| e.to_string())?;
        let native = window.ns_window().map_err(|e| e.to_string())?.cast::<objc2_app_kit::NSWindow>();
        // Commands that are not async run on the main thread, where AppKit has to be called.
        let native = unsafe { native.as_ref() }.ok_or("No window")?;
        let mut frame = native.frame();
        frame.origin.x = f64::from(x) / scale;
        frame.size.width = f64::from(width) / scale;
        native.setFrame_display(frame, true);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, x, width);
        Err("Not supported".into())
    }
}

#[tauri::command]
fn set_menu_locale(app: tauri::AppHandle, locale: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if let Some(menu) = app.menu() {
        let items = menu.items().map_err(|e| e.to_string())?;
        if let Some(MenuItemKind::Submenu(group)) = items.first() {
            let (settings, quit) = match locale.as_str() {
                "zh-CN" => ("设置…", "退出"),
                _ => ("Settings…", "Quit"),
            };
            if let Some(MenuItemKind::MenuItem(item)) = group.get("onebox-settings") {
                item.set_text(settings).map_err(|e| e.to_string())?;
            }
            if let Some(MenuItemKind::MenuItem(item)) = group.get(QUIT) {
                item.set_text(format!("{quit} {}", app.package_info().name))
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, locale);
    Ok(())
}

#[cfg(target_os = "macos")]
fn editor_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    // Tauri's first submenu ends with the native Quit action. Route Quit through
    // CloseRequested so the webview can finish saving before the process exits.
    if let Some(MenuItemKind::Submenu(group)) = menu.items()?.first() {
        group.insert(&MenuItem::with_id(app, "onebox-settings", "Settings…", true, Some("CmdOrCtrl+,"))?, 2)?;
        group.insert(&tauri::menu::PredefinedMenuItem::separator(app)?, 3)?;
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
        })
        .manage(ai::Ai::default())
        .manage(app_update::Loaded::default())
        .manage(attachments::MediaJobs::default())
        .manage(staging::Staging::default())
        .setup(|app| {
            attachments::tidy_unfinished(app.handle());
            #[cfg(target_os = "macos")]
            web_search_menu::install();
            Ok(())
        })
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            app_update::update_status,
            app_update::update_find,
            app_update::update_load,
            app_update::update_install,
            title_bar_button_center,
            place_window,
            window_drag::arm_window_drag,
            window_glide::glide_window,
            set_menu_locale,
            research::research_page,
            web_page::daily_news_feed,
            web_page::x_timeline,
            news_store::news_store,
            reader::reader_store,
            reader::reader_feed,
            reader::reader_article,
            reader::reader_comments,
            reader_sync::reader_sync,
            reader_sync::reader_sync_folder,
            reader_sync::local_backups,
            reader_sync::note_orders,
            reader_sync::note_order_set,
            reader_sync::note_folders,
            reader_sync::note_folders_set,
            news_backup::news_restore,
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
            document_updates::document_updates,
            fs::write_document,
            fs::document_version,
            vault::vault_status,
            vault::vault_create,
            vault::vault_unlock,
            vault::vault_lock,
            vault::vault_change_password,
            vault::vault_inspect,
            vault::vault_seal,
            markdown::open_document,
            markdown::document_batch,
            markdown::release_document,
            attachments::import_attachment,
            attachments::import_video,
            attachments::download_video,
            attachments::download_images,
            attachments::download_x_article,
            attachments::x_post_photos,
            attachments::video_cover,
            attachments::video_choices,
            attachments::public_x_post,
            attachments::x_author,
            attachments::x_playback,
            attachments::cancel_media_import,
            staging::stage_images,
            staging::retry_staged,
            staging::commit_staged,
            staging::discard_staged,
            attachments::video_asset_path,
            attachments::media_details,
            subtitle_plugins::subtitle_plugins,
            subtitle_plugins::hymt::translate_local,
            subtitle_plugins::check_subtitle_updates,
            subtitle_plugins::manage_subtitle_plugin,
            subtitles::video_subtitles,
            subtitles::transcribe_video,
            subtitles::burn::export_video,
            attachments::import_inline_attachment,
            attachments::check_image_budget,
            attachments::read_image,
            attachments::read_image_thumbnail,
            markdown::gallery_pictures,
            attachments::copy_image_to_clipboard,
            attachments::copy_media_to_clipboard,
            #[cfg(target_os = "macos")]
            clipboard::clipboard_stamp,
            #[cfg(target_os = "macos")]
            clipboard::clipboard_paths,
            attachments::image_version,
            attachments::open_relative_attachment,
            attachments::resolve_relative_preview,
            attachments::open_web_link,
            web_preview::web_link_preview,
            browser::browser_open,
            browser::browser_bounds,
            browser::local_page_open,
            browser::local_page_bounds,
            browser::local_page_visible,
            browser::local_page_close,
            browser::browser_visible,
            browser::browser_history,
            browser::browser_reload,
            browser::browser_close,
            browser::site_search,
            source_store::source_store,
            browser::site_results,
            browser::site_detail,
            browser::zhihu_topic,
            feed_search::feed_search,
            browser::site_search_frame,
            attachments::plan_document_transfer,
            attachments::transfer_document,
            knowledge::knowledge_scan,
            knowledge::summary::knowledge_previews,
            knowledge::knowledge_search,
            knowledge::knowledge_passages,
            workspace::select_workspace_root,
            workspace::rename_workspace_root,
            workspace::update_workspace_folder,
            workspace::dropped_workspace_directories,
            workspace::restore_workspace_root,
            workspace::clear_workspace_root,
            workspace::create_workspace_entry,
            workspace::source_notes::append_source_note,
            workspace::source_notes::create_inbox_note,
            workspace::source_notes::discard_empty_note,
            workspace::trash_workspace_entry,
            workspace::asset_check::check_workspace_assets,
            workspace::asset_check::trash_unused_assets,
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
        if event.id() == "onebox-settings" {
            use tauri::Emitter;
            let _ = app.emit_to("main", "onebox-settings", ());
        } else if event.id() == QUIT {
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
