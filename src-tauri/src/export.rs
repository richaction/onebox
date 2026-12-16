use percent_encoding::percent_decode_str;
use tauri::{
    ipc::{InvokeBody, Request},
    AppHandle,
};

#[tauri::command]
pub async fn copy_wechat_article(app: AppHandle, html: String, text: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        objc2::rc::autoreleasepool(|_| {
            let board = objc2_app_kit::NSPasteboard::generalPasteboard();
            crate::clipboard::write_article_to_pasteboard(&board, &html, &text)
        })
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        use tauri_plugin_clipboard_manager::ClipboardExt;
        app.clipboard().write_html(html, Some(text)).map_err(|e| e.to_string())
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, html, text);
        Err("当前平台不支持富文本剪贴板".into())
    }
}

#[tauri::command]
pub async fn export_markdown(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let header = request
        .headers()
        .get("x-onebox-export-path")
        .and_then(|h| h.to_str().ok())
        .ok_or("missing export path")?;
    let path = crate::fs::selected_path(
        &app,
        percent_decode_str(header)
            .decode_utf8()
            .map_err(|e| e.to_string())?
            .into_owned(),
    )?;
    let extension = path
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(extension.as_str(), "pdf" | "docx" | "html" | "vtt") {
        return Err("导出文件扩展名无效".into());
    }
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("missing export bytes".into());
    };
    let output = if extension == "pdf" {
        crate::pdf::print(&app, bytes).await?
    } else {
        bytes.clone()
    };
    tokio::task::spawn_blocking(move || crate::fs::write_bytes(&path, &output).map_err(|e| e.to_string()))
    .await
    .map_err(|e| e.to_string())?
}
