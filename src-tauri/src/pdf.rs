//! Print offline export HTML to an A4 PDF with the system web view, so no
//! browser engine has to be downloaded or bundled.
//!
//! macOS: a hidden, never-shown window hosts a WKWebView. Once the page and its
//! fonts are loaded, an NSPrintOperation with the "save" job disposition writes
//! the PDF without showing any panel. WebKit paginates with the CSS `@page`
//! rules; `NSPrintInfo` margins are ignored by WKWebView printing.
use std::{path::Path, time::Duration};
use tauri::AppHandle;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const TIMEOUT: Duration = Duration::from_secs(120);

/// Prints `html` and returns the PDF bytes.
pub(crate) async fn print(app: &AppHandle, html: &[u8]) -> Result<Vec<u8>, String> {
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let output = dir.path().join("document.pdf");
    // Enforce an offline input even for a caller other than the editor.
    let policy = r#"<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">"#;
    let html = format!("{policy}{}", String::from_utf8_lossy(html));
    platform::print(app, html, output.clone()).await?;
    read_pdf(&output)
}

fn read_pdf(path: &Path) -> Result<Vec<u8>, String> {
    let bytes = std::fs::read(path).map_err(|_| "系统打印没有生成 PDF 文件".to_owned())?;
    if !bytes.starts_with(b"%PDF-") {
        return Err("PDF 文件无效".into());
    }
    Ok(bytes)
}

#[cfg(target_os = "macos")]
mod platform {
    use std::{cell::RefCell, collections::HashMap, ffi::c_void, path::PathBuf, time::Duration};

    use block2::RcBlock;
    use objc2::{
        define_class, msg_send, rc::Retained, runtime::{AnyObject, Bool, ProtocolObject}, sel,
        DefinedClass, MainThreadMarker, MainThreadOnly,
    };
    use objc2_app_kit::{
        NSBackingStoreType, NSPrintInfo, NSPrintJobSavingURL, NSPrintOperation, NSPrintSaveJob,
        NSPrintingPaginationMode, NSWindow, NSWindowStyleMask,
    };
    use objc2_foundation::{NSError, NSObject, NSPoint, NSRect, NSSize, NSString, NSURL};
    use objc2_web_kit::{WKWebView, WKWebViewConfiguration};
    use tauri::AppHandle;
    use tokio::sync::oneshot;

    /// A4 in points; the web view lays the page out at this width.
    const A4: NSSize = NSSize { width: 595.28, height: 841.89 };

    struct Job {
        window: Retained<NSWindow>,
        web: Retained<WKWebView>,
        _delegate: Option<Retained<PrintDelegate>>,
    }

    thread_local! {
        // Main-thread only: AppKit objects never leave the main thread.
        static JOBS: RefCell<HashMap<u64, Job>> = RefCell::new(HashMap::new());
    }

    struct Ivars {
        done: RefCell<Option<oneshot::Sender<bool>>>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "OneboxPdfPrintDelegate"]
        #[ivars = Ivars]
        struct PrintDelegate;

        impl PrintDelegate {
            #[unsafe(method(printOperationDidRun:success:contextInfo:))]
            fn did_run(&self, _operation: &NSPrintOperation, success: Bool, _context: *mut c_void) {
                // Only report here; the job (and this delegate) is released later.
                if let Some(done) = self.ivars().done.borrow_mut().take() {
                    let _ = done.send(success.as_bool());
                }
            }
        }
    );

    impl PrintDelegate {
        fn new(mtm: MainThreadMarker, done: oneshot::Sender<bool>) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(Ivars { done: RefCell::new(Some(done)) });
            unsafe { msg_send![super(this), init] }
        }
    }

    fn finish(id: u64) {
        // Drop the job after AppKit has returned from the callback.
        let job = JOBS.with(|jobs| jobs.borrow_mut().remove(&id));
        if let Some(job) = job {
            unsafe { job.web.stopLoading() };
            job.window.setContentView(None);
        }
    }

    /// Runs `f` on the main thread and returns its result.
    async fn on_main<T: Send + 'static>(
        app: &AppHandle,
        f: impl FnOnce(MainThreadMarker) -> T + Send + 'static,
    ) -> Result<T, String> {
        let (send, receive) = oneshot::channel();
        app.run_on_main_thread(move || {
            let mtm = MainThreadMarker::new().expect("main thread");
            let _ = send.send(f(mtm));
        })
        .map_err(|e| e.to_string())?;
        receive.await.map_err(|_| "主线程任务被取消".to_owned())
    }

    /// Asks the page whether its document and fonts finished loading.
    fn ready(mtm: MainThreadMarker, id: u64) -> oneshot::Receiver<bool> {
        let _ = mtm;
        let (send, receive) = oneshot::channel();
        JOBS.with(|jobs| {
            let jobs = jobs.borrow();
            let Some(job) = jobs.get(&id) else { return };
            if unsafe { job.web.isLoading() } {
                let _ = send.send(false);
                return;
            }
            let send = RefCell::new(Some(send));
            let handler = RcBlock::new(move |result: *mut AnyObject, _error: *mut NSError| {
                let loaded = unsafe { result.as_ref() }
                    .and_then(|value| value.downcast_ref::<NSString>())
                    .is_some_and(|value| value.to_string() == "complete:loaded");
                if let Some(send) = send.borrow_mut().take() {
                    let _ = send.send(loaded);
                }
            });
            let script = NSString::from_str("document.readyState + ':' + document.fonts.status");
            unsafe { job.web.evaluateJavaScript_completionHandler(&script, Some(&handler)) };
        });
        receive
    }

    pub(super) async fn print(app: &AppHandle, html: String, output: PathBuf) -> Result<(), String> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        on_main(app, move |mtm| {
            let frame = NSRect::new(NSPoint::new(0.0, 0.0), A4);
            let window = unsafe {
                NSWindow::initWithContentRect_styleMask_backing_defer(
                    NSWindow::alloc(mtm),
                    frame,
                    NSWindowStyleMask::Borderless,
                    NSBackingStoreType::Buffered,
                    false,
                )
            };
            unsafe { window.setReleasedWhenClosed(false) };
            let configuration = unsafe { WKWebViewConfiguration::new(mtm) };
            let web = unsafe {
                WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), frame, &configuration)
            };
            window.setContentView(Some(&web));
            unsafe { web.loadHTMLString_baseURL(&NSString::from_str(&html), None) };
            JOBS.with(|jobs| jobs.borrow_mut().insert(id, Job { window, web, _delegate: None }));
        })
        .await?;

        // The timeout wraps only the work, so the cleanup below runs in every outcome.
        let result = tokio::time::timeout(super::TIMEOUT, async {
            loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let check = on_main(app, move |mtm| ready(mtm, id)).await?;
                if check.await.unwrap_or(false) {
                    break;
                }
            }
            let (done, finished) = oneshot::channel();
            on_main(app, move |mtm| start_printing(mtm, id, output, done)).await??;
            match finished.await {
                Ok(true) => Ok(()),
                Ok(false) => Err("系统打印失败".to_owned()),
                Err(_) => Err("系统打印被中断".to_owned()),
            }
        })
        .await
        .unwrap_or_else(|_| Err("PDF 排版超时".to_owned()));
        // Release the window, web view and delegate in every outcome.
        let _ = on_main(app, move |_| finish(id)).await;
        result
    }

    fn start_printing(
        mtm: MainThreadMarker,
        id: u64,
        output: PathBuf,
        done: oneshot::Sender<bool>,
    ) -> Result<(), String> {
        // Clone out of the table so no borrow is held while AppKit runs the operation.
        let (window, web) = JOBS
            .with(|jobs| jobs.borrow().get(&id).map(|job| (job.window.clone(), job.web.clone())))
            .ok_or("打印任务已结束")?;
        {
            let info: Retained<NSPrintInfo> = unsafe { msg_send![&*NSPrintInfo::sharedPrintInfo(), copy] };
            info.setPaperSize(A4);
            info.setHorizontalPagination(NSPrintingPaginationMode::Automatic);
            info.setVerticalPagination(NSPrintingPaginationMode::Automatic);
            info.setHorizontallyCentered(false);
            info.setVerticallyCentered(false);
            unsafe {
                info.setJobDisposition(NSPrintSaveJob);
                let url = NSURL::fileURLWithPath(&NSString::from_str(&output.to_string_lossy()));
                info.dictionary().setObject_forKey(&url, ProtocolObject::from_ref(NSPrintJobSavingURL));
            }
            let operation = unsafe { web.printOperationWithPrintInfo(&info) };
            operation.setShowsPrintPanel(false);
            operation.setShowsProgressPanel(false);
            // Without a frame the web view prints blank pages.
            if let Some(view) = operation.view() {
                view.setFrame(web.frame());
            }
            let delegate = PrintDelegate::new(mtm, done);
            JOBS.with(|jobs| {
                if let Some(job) = jobs.borrow_mut().get_mut(&id) {
                    job._delegate = Some(delegate.clone());
                }
            });
            unsafe {
                operation.runOperationModalForWindow_delegate_didRunSelector_contextInfo(
                    &window,
                    Some(&delegate),
                    Some(sel!(printOperationDidRun:success:contextInfo:)),
                    std::ptr::null_mut(),
                );
            }
        }
        Ok(())
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use std::path::PathBuf;
    use tauri::AppHandle;

    pub(super) async fn print(_app: &AppHandle, _html: String, _output: PathBuf) -> Result<(), String> {
        Err("当前平台暂不支持导出 PDF".into())
    }
}
