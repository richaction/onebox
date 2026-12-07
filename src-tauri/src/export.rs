use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use percent_encoding::percent_decode_str;
use tauri::{
    ipc::{InvokeBody, Request},
    AppHandle, Manager,
};

fn print_pdf(engine: &Path, html: &[u8]) -> Result<Vec<u8>, String> {
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let input = dir.path().join("document.html");
    let output = dir.path().join("document.pdf");
    // Enforce an offline input even for a caller other than the editor.
    let policy = br#"<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">"#;
    fs::write(&input, [policy.as_slice(), html].concat()).map_err(|e| e.to_string())?;
    let url = tauri::Url::from_file_path(&input).map_err(|_| "invalid temporary path")?;
    let mut child = Command::new(engine)
        .args([
            "--headless",
            "--disable-gpu",
            "--disable-background-networking",
            "--no-pdf-header-footer",
        ])
        .arg(format!(
            "--user-data-dir={}",
            dir.path().join("profile").display()
        ))
        .arg(format!("--print-to-pdf={}", output.display()))
        .arg(url.as_str())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("无法启动 PDF 引擎：{e}"))?;
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            if !status.success() {
                return Err(format!("PDF 引擎退出：{status}"));
            }
            break;
        }
        if start.elapsed() > Duration::from_secs(120) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("PDF 排版超时".into());
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    let bytes = fs::read(output).map_err(|e| e.to_string())?;
    if !bytes.starts_with(b"%PDF-") {
        return Err("PDF 文件无效".into());
    }
    Ok(bytes)
}

fn engine(app: &AppHandle) -> Result<PathBuf, String> {
    let exe = if cfg!(windows) {
        "chrome-headless-shell.exe"
    } else {
        "chrome-headless-shell"
    };
    if cfg!(debug_assertions) {
        let local = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("pdf-engine")
            .join(exe);
        if local.is_file() {
            return Ok(local);
        }
    }
    Ok(app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("pdf-engine")
        .join(exe))
}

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
    if !matches!(extension.as_str(), "pdf" | "docx" | "html") {
        return Err("导出文件扩展名无效".into());
    }
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("missing export bytes".into());
    };
    let bytes = bytes.clone();
    let engine = engine(&app)?;
    tokio::task::spawn_blocking(move || {
        let output = if extension == "pdf" {
            print_pdf(&engine, &bytes)?
        } else {
            bytes
        };
        crate::fs::write_bytes(&path, &output).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires the prepared Chromium engine and a desktop session"]
    fn prints_offline_html_with_the_packaged_engine() {
        let exe = if cfg!(windows) {
            "chrome-headless-shell.exe"
        } else {
            "chrome-headless-shell"
        };
        let engine = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("pdf-engine")
            .join(exe);
        let pdf = print_pdf(
            &engine,
            "<html lang='zh-CN'><style>@page{size:A4}</style><h1>中文排版</h1></html>".as_bytes(),
        )
        .unwrap();
        assert!(pdf.starts_with(b"%PDF-"));
        assert!(pdf.ends_with(b"%%EOF\n") || pdf.ends_with(b"%%EOF"));
    }
}
