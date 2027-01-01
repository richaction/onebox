//! The side browser: a system WKWebView that Onebox lays over the panel beside the document, as a
//! plain subview of the main window. It is not a Tauri web view: it has no IPC at all, so pages
//! cannot reach Onebox's commands, files or documents, and the editor's own web view stays the
//! window's content view (Tauri's multi-webview mode changed drag-and-drop and keyboard focus).

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Url};

const EVENT: &str = "onebox-browser";
/// The same for a local HTML file that runs in its preview.
const LOCAL_EVENT: &str = "onebox-local-page";
/// Keeps the side browser's cookies and storage apart from the app's own web view (macOS 14+).
#[cfg(target_os = "macos")]
const DATA_STORE: [u8; 16] = *b"onebox-browser-1";

#[derive(Clone, Copy, Deserialize)]
pub struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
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

fn emit(app: &AppHandle, local: bool, event: BrowserEvent) {
    let _ = app.emit_to("main", if local { LOCAL_EVENT } else { EVENT }, event);
}

/// An HTML file to run, and the folder it may load its scripts, styles and pictures from.
fn local_page(path: &str) -> Result<(std::path::PathBuf, std::path::PathBuf), String> {
    let file = std::fs::canonicalize(path).map_err(|_| "找不到这个文件。".to_string())?;
    let html = file.extension().and_then(|kind| kind.to_str()).is_some_and(|kind| ["html", "htm", "xhtml"].contains(&kind.to_ascii_lowercase().as_str()));
    let folder = file.parent().map(std::path::Path::to_path_buf).filter(|_| html && file.is_file()).ok_or("只能运行 HTML 文件。")?;
    Ok((file, folder))
}

/// Onebox's own page address: the side browser must never load it.
fn own_origin(app: &AppHandle) -> Url {
    app.config().build.dev_url.clone().unwrap_or_else(|| Url::parse("tauri://localhost").expect("static URL"))
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{emit, hand_to_system, web_address, Bounds, BrowserEvent, DATA_STORE};
    use std::path::PathBuf;
    use block2::DynBlock;
    use objc2::{
        define_class, msg_send, rc::Retained, runtime::{AnyClass, ProtocolObject}, sel, ClassType, DefinedClass,
        MainThreadMarker, MainThreadOnly,
    };
    use objc2_app_kit::{NSView, NSWindow};
    use objc2_foundation::{NSArray, NSHTTPCookie, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString, NSURL, NSURLRequest, NSUUID};
    use objc2_web_kit::{
        WKNavigation, WKNavigationAction, WKNavigationActionPolicy, WKNavigationDelegate, WKNavigationResponse,
        WKNavigationResponsePolicy, WKNavigationType, WKUIDelegate, WKWebView, WKWebViewConfiguration, WKWebsiteDataStore,
        WKAudiovisualMediaTypes, WKUserScript, WKUserScriptInjectionTime, WKWindowFeatures,
    };
    use std::cell::RefCell;
    use tauri::{AppHandle, Manager, Url};
    use tokio::sync::oneshot;

    struct View {
        web: Retained<WKWebView>,
        _delegate: Retained<Delegate>,
        login: bool,
    }

    thread_local! {
        // Main-thread only: AppKit objects never leave the main thread.
        static X_DETAIL: RefCell<Option<View>> = const { RefCell::new(None) };
        static ZHIHU_DETAIL: RefCell<Option<View>> = const { RefCell::new(None) };
        static X_RESULTS: RefCell<Option<View>> = const { RefCell::new(None) };
        static ZHIHU_RESULTS: RefCell<Option<View>> = const { RefCell::new(None) };
        static X_POST: RefCell<Option<View>> = const { RefCell::new(None) };
        static X_FOLLOWING: RefCell<Option<View>> = const { RefCell::new(None) };
        static X_ARTICLE: RefCell<Option<View>> = const { RefCell::new(None) };
        static ZHIHU_TOPIC: RefCell<Option<View>> = const { RefCell::new(None) };
        /// A question the reader opened, read with their own sign-in.
        static ZHIHU_SESSION: RefCell<Option<View>> = const { RefCell::new(None) };
        // What Zhihu gives any visitor. Kept while Onebox runs, and never signed in.
        static VISITOR: RefCell<Option<Retained<WKWebsiteDataStore>>> = const { RefCell::new(None) };
        static LOGIN: RefCell<Option<View>> = const { RefCell::new(None) };
        static VIEW: RefCell<Option<View>> = const { RefCell::new(None) };
        // A local HTML file that runs in its preview. Gone with the preview, and all it stored with it.
        static LOCAL: RefCell<Option<View>> = const { RefCell::new(None) };
    }

    struct Ivars {
        app: AppHandle,
        own: Url,
        search_host: Option<String>,
        /// Of a local file that runs: the folder it may use.
        folder: Option<PathBuf>,
    }

    fn url_of(url: Option<Retained<NSURL>>) -> Option<Url> {
        url.and_then(|url| url.absoluteString()).and_then(|text| Url::parse(&text.to_string()).ok())
    }

    fn load(web: &WKWebView, url: &Url) {
        if let Some(address) = NSURL::URLWithString(&NSString::from_str(url.as_str())) {
            unsafe { web.loadRequest(&NSURLRequest::requestWithURL(&address)) };
        }
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "OneboxSideBrowserDelegate"]
        #[ivars = Ivars]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl WKNavigationDelegate for Delegate {
            #[unsafe(method(webView:decidePolicyForNavigationAction:decisionHandler:))]
            fn decide_action(&self, web: &WKWebView, action: &WKNavigationAction, decide: &DynBlock<dyn Fn(WKNavigationActionPolicy)>) {
                let Some(url) = url_of(unsafe { action.request().URL() }) else {
                    decide.call((WKNavigationActionPolicy::Cancel,));
                    return;
                };
                if let Some(host) = &self.ivars().search_host {
                    // Never let a different origin replace the site named by the login dialog.
                    if unsafe { action.targetFrame() }.is_none_or(|f| unsafe { f.isMainFrame() }) {
                        let allowed = url.scheme() == "https" && url.host_str() == Some(host)
                            && url.port().is_none() && unsafe { action.targetFrame() }.is_some();
                        decide.call((if allowed { WKNavigationActionPolicy::Allow } else { WKNavigationActionPolicy::Cancel },));
                        return;
                    }
                }
                if let Some(folder) = &self.ivars().folder {
                    // Nobody vouches for this page. It stays in its place, opens no apps, and only a link that
                    // was clicked leads to the web, in the default browser.
                    let frame = unsafe { action.targetFrame() };
                    let whole = frame.is_none_or(|frame| unsafe { frame.isMainFrame() });
                    let web = web_address(&url, &self.ivars().own);
                    let allowed = match url.scheme() {
                        "about" | "blob" | "data" => !whole || url.scheme() == "about",
                        "file" => url.to_file_path().is_ok_and(|path| path.starts_with(folder)),
                        _ => web && !whole,
                    };
                    if whole && web && unsafe { action.navigationType() } == WKNavigationType::LinkActivated { hand_to_system(&url) }
                    decide.call((if allowed { WKNavigationActionPolicy::Allow } else { WKNavigationActionPolicy::Cancel },));
                    return;
                }
                if matches!(url.scheme(), "about" | "blob" | "data") {
                    decide.call((WKNavigationActionPolicy::Allow,));
                } else if web_address(&url, &self.ivars().own) {
                    // A link meant for a new window opens in place: the side browser has one page.
                    if unsafe { action.targetFrame() }.is_none() {
                        load(web, &url);
                        decide.call((WKNavigationActionPolicy::Cancel,));
                    } else {
                        decide.call((WKNavigationActionPolicy::Allow,));
                    }
                } else {
                    if self.ivars().search_host.is_none() && !matches!(url.scheme(), "http" | "https") {
                        hand_to_system(&url);
                    }
                    decide.call((WKNavigationActionPolicy::Cancel,));
                }
            }

            #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
            fn decide_response(&self, _web: &WKWebView, response: &WKNavigationResponse, decide: &DynBlock<dyn Fn(WKNavigationResponsePolicy)>) {
                // What the page cannot show is a download: the default browser handles those.
                if unsafe { response.canShowMIMEType() } {
                    decide.call((WKNavigationResponsePolicy::Allow,));
                } else {
                    if let Some(url) = url_of(unsafe { response.response().URL() }) {
                        if self.ivars().search_host.is_none() && self.ivars().folder.is_none() { hand_to_system(&url); }
                    }
                    decide.call((WKNavigationResponsePolicy::Cancel,));
                }
            }

            #[unsafe(method(webView:didStartProvisionalNavigation:))]
            fn started(&self, web: &WKWebView, _navigation: Option<&WKNavigation>) {
                if self.ivars().search_host.is_some() { return; }
                if let Some(url) = url_of(unsafe { web.URL() }) {
                    emit(&self.ivars().app, self.ivars().folder.is_some(), BrowserEvent::Loading { url: url.to_string() });
                }
            }

            #[unsafe(method(webView:didFinishNavigation:))]
            fn finished(&self, web: &WKWebView, _navigation: Option<&WKNavigation>) {
                self.settle(web);
            }

            #[unsafe(method(webView:didFailNavigation:withError:))]
            fn failed(&self, web: &WKWebView, _navigation: Option<&WKNavigation>, _error: &objc2_foundation::NSError) {
                self.settle(web);
            }

            #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
            fn failed_early(&self, web: &WKWebView, _navigation: Option<&WKNavigation>, _error: &objc2_foundation::NSError) {
                self.settle(web);
            }
        }

        unsafe impl WKUIDelegate for Delegate {
            #[unsafe(method(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:))]
            fn create(&self, web: &WKWebView, _configuration: &WKWebViewConfiguration, action: &WKNavigationAction, _features: &WKWindowFeatures) -> *mut WKWebView {
                if self.ivars().search_host.is_some() || self.ivars().folder.is_some() { return std::ptr::null_mut(); }
                // window.open() and target=_blank: load here instead of opening a window.
                if let Some(url) = url_of(unsafe { action.request().URL() }) {
                    if web_address(&url, &self.ivars().own) {
                        load(web, &url);
                    }
                }
                // No new web view: WebKit then opens nothing.
                std::ptr::null_mut()
            }
        }
    );

    impl Delegate {
        fn new(mtm: MainThreadMarker, app: AppHandle, own: Url, search_host: Option<String>, folder: Option<PathBuf>) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(Ivars { app, own, search_host, folder });
            unsafe { msg_send![super(this), init] }
        }

        /// Loading stopped (finished or failed): report where the page is and its title.
        fn settle(&self, web: &WKWebView) {
            if self.ivars().search_host.is_some() { return; }
            let (app, local) = (&self.ivars().app, self.ivars().folder.is_some());
            if let Some(url) = url_of(unsafe { web.URL() }) {
                emit(app, local, BrowserEvent::Loaded { url: url.to_string() });
            }
            if let Some(title) = unsafe { web.title() } {
                emit(app, local, BrowserEvent::Title { title: title.to_string() });
            }
        }
    }

    /// A separate cookie and storage store where the system has them (macOS 14+).
    fn data_store(mtm: MainThreadMarker) -> Retained<WKWebsiteDataStore> {
        let class: &AnyClass = WKWebsiteDataStore::class();
        let available: bool = unsafe { msg_send![class, respondsToSelector: sel!(dataStoreForIdentifier:)] };
        if available {
            let identifier = NSUUID::from_bytes(DATA_STORE);
            unsafe { WKWebsiteDataStore::dataStoreForIdentifier(&identifier, mtm) }
        } else {
            unsafe { WKWebsiteDataStore::defaultDataStore(mtm) }
        }
    }

    /// The editor's web view and the window content view that holds it.
    fn editor_views(app: &AppHandle) -> Option<(Retained<NSView>, Retained<NSView>)> {
        let window = app.get_webview_window("main")?;
        let ns_window = window.ns_window().ok()? as *mut NSWindow;
        let ns_window = unsafe { ns_window.as_ref()? };
        let content = ns_window.contentView()?;
        // The editor's WKWebView is the first web view inside the content view.
        let editor = content.subviews().iter().find(|view| view.isKindOfClass(WKWebView::class()))?;
        Some((content, editor))
    }

    /// Converts the panel's CSS rectangle (top-left origin) into the content view's coordinates.
    fn frame(parent: &NSView, bounds: Bounds) -> NSRect {
        let height = parent.bounds().size.height;
        let y = if parent.isFlipped() { bounds.y } else { height - bounds.y - bounds.height };
        NSRect::new(NSPoint::new(bounds.x, y), NSSize::new(bounds.width.max(1.0), bounds.height.max(1.0)))
    }

    fn with_view<T>(f: impl FnOnce(&WKWebView) -> T) -> Option<T> { with_page(false, f) }

    /// The page of the side browser, or the local one.
    fn with_page<T>(local: bool, f: impl FnOnce(&WKWebView) -> T) -> Option<T> {
        (if local { &LOCAL } else { &VIEW }).with(|view| view.borrow().as_ref().map(|view| f(&view.web)))
    }

    /// Hands keyboard focus back to the editor when the side browser had it.
    fn release_focus(app: &AppHandle, web: &WKWebView) {
        let Some((_, editor)) = editor_views(app) else { return };
        let Some(window) = web.window() else { return };
        let mut responder = window.firstResponder().and_then(|r| r.downcast::<NSView>().ok());
        while let Some(view) = responder {
            if std::ptr::eq(&*view, &**web as &NSView) {
                window.makeFirstResponder(Some(&editor));
                return;
            }
            responder = unsafe { view.superview() };
        }
    }

    /// Runs `f` on the main thread and returns its result.
    async fn on_main<T: Send + 'static>(app: &AppHandle, f: impl FnOnce(MainThreadMarker) -> T + Send + 'static) -> Result<T, String> {
        let (send, receive) = oneshot::channel();
        app.run_on_main_thread(move || {
            let mtm = MainThreadMarker::new().expect("main thread");
            let _ = send.send(f(mtm));
        })
        .map_err(|e| e.to_string())?;
        receive.await.map_err(|_| "主线程任务被取消".to_owned())
    }

    // Login and search share a website store. Keep the results view outside the
    // visible area. A detached WKWebView doesn't lay out X's virtualized feed.
    type Slot = &'static std::thread::LocalKey<RefCell<Option<View>>>;

    fn source_slot(site: &str) -> Result<Slot, String> {
        match site {
            "x" => Ok(&X_RESULTS),
            "zhihu" => Ok(&ZHIHU_RESULTS),
            "login" => Ok(&LOGIN),
            _ => Err("未知搜索来源".into()),
        }
    }

    fn clear_search(slot: Slot) {
        slot.with(|slot| {
            if let Some(view) = slot.take() {
                unsafe {
                    view.web.setNavigationDelegate(None);
                    view.web.setUIDelegate(None);
                    view.web.stopLoading();
                    view.web.removeFromSuperview();
                }
            }
        });
    }

    async fn load_source(app: AppHandle, url: Url, login: Option<Bounds>, slot: Slot) -> Result<(), String> {
        let script = login.is_some().then_some(include_str!("site-login.js"));
        load_with(app, url, login, slot, script).await
    }

    async fn load_with(app: AppHandle, url: Url, login: Option<Bounds>, slot: Slot, script: Option<&'static str>) -> Result<(), String> {
        on_main(&app.clone(), move |mtm| {
            clear_search(slot);
            let (parent, editor) = editor_views(&app).ok_or("找不到编辑器窗口。")?;
            let rect = login.map(|b| frame(&parent, b))
                .unwrap_or_else(|| NSRect::new(NSPoint::new(-1100., 0.), NSSize::new(1100., 1800.)));
            let config = unsafe { WKWebViewConfiguration::new(mtm) };
            // Leave proxyConfigurations unset. Login and search use the same
            // system proxy rules (including PAC and exceptions) and site store.
            // Without a session, topics of Zhihu are read as a visitor, apart from every sign-in.
            let store = if std::ptr::eq(slot, &ZHIHU_TOPIC) {
                VISITOR.with(|visitor| visitor.borrow_mut().get_or_insert_with(|| unsafe { WKWebsiteDataStore::nonPersistentDataStore(mtm) }).clone())
            } else { data_store(mtm) };
            unsafe { config.setWebsiteDataStore(&store) };
            if let Some(source) = script {
                let source = NSString::from_str(source);
                unsafe {
                    let script = WKUserScript::initWithSource_injectionTime_forMainFrameOnly(
                        WKUserScript::alloc(mtm), &source, WKUserScriptInjectionTime::AtDocumentStart, true,
                    );
                    config.userContentController().addUserScript(&script);
                }
            }
            if login.is_none() {
                unsafe { config.setMediaTypesRequiringUserActionForPlayback(WKAudiovisualMediaTypes::All) };
            }
            let web = unsafe { WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), rect, &config) };
            let delegate = Delegate::new(mtm, app.clone(), super::own_origin(&app), url.host_str().map(String::from), None);
            unsafe {
                web.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
                web.setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            }
            if login.is_none() {
                unsafe { let _: () = msg_send![&*web, setAccessibilityHidden: true]; }
            }
            parent.addSubview_positioned_relativeTo(&web, objc2_app_kit::NSWindowOrderingMode::Above, Some(&editor));
            load(&web, &url);
            slot.with(|slot| slot.replace(Some(View { web, _delegate: delegate, login: login.is_some() })));
            Ok(())
        }).await?
    }

    pub async fn search(app: AppHandle, site: &str, url: Url, login: Option<Bounds>) -> Result<(), String> {
        load_source(app, url, login, if login.is_some() { &LOGIN } else { source_slot(site)? }).await
    }

    /// Shows a question in the sign-in window, where Zhihu asks a flagged visitor for its human check.
    pub async fn verify(app: AppHandle, url: Url, bounds: Bounds) -> Result<(), String> {
        load_with(app, url, Some(bounds), &LOGIN, Some(include_str!("site-verify.js"))).await
    }

    pub async fn search_frame(app: &AppHandle, bounds: Option<Bounds>, site: Option<String>) -> Result<(), String> {
        let target = site.as_deref().map(source_slot).transpose()?;
        on_main(app, move |_| {
            let Some(bounds) = bounds else {
                if let Some(slot) = target { return clear_search(slot) }
                for slot in [&X_RESULTS, &ZHIHU_RESULTS, &LOGIN] { clear_search(slot) }
                return;
            };
            LOGIN.with(|slot| {
                if let Some(view) = slot.borrow().as_ref().filter(|view| view.login) {
                    if let Some(parent) = unsafe { view.web.superview() } {
                        view.web.setFrame(frame(&parent, bounds));
                    }
                }
            });
        }).await
    }

    // Each platform can read one original while the other is loading. Keep
    // both readers separate from the feeds, login overlay and side browser.
    pub async fn detail(app: AppHandle, url: Url) -> Result<Option<String>, String> {
        static X_READER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        static ZHIHU_READER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let (slot, reader) = if url.host_str() == Some("x.com") {
            (&X_DETAIL, &X_READER)
        } else {
            (&ZHIHU_DETAIL, &ZHIHU_READER)
        };
        let _lock = reader.lock().await;
        load_source(app.clone(), url.clone(), None, slot).await?;
        let result = tokio::time::timeout(std::time::Duration::from_secs(9), async {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                if let Some(text) = evaluate(&app, slot, false, Some(url.clone())).await? {
                    return Ok(Some(text));
                }
            }
        }).await.unwrap_or(Ok(None));
        on_main(&app, move |_| clear_search(slot)).await?;
        result
    }

    // Open one X post in the reader's own session.
    /// How long the page of a post may take to begin, in milliseconds, before it is asked for anew.
    const CONNECTING: [u64; 3] = [2_000, 3_000, 5_000];

    pub async fn x_post(app: &AppHandle, page: &str, article: bool, stop: &std::sync::atomic::AtomicBool) -> Result<Option<serde_json::Value>, String> {
        static READER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        // An article needs the whole post, which takes longer than its media alone.
        let read = format!("location.origin === 'https://x.com' ? (() => {{ window.__oneboxArticle = {article}; return {} }})() : 'waiting'",
            include_str!("x-post-read.js").trim_start_matches(|c| c != '('));
        let stopped = || stop.load(std::sync::atomic::Ordering::Relaxed);
        let _lock = READER.lock().await;
        if stopped() { return Ok(None) }
        let url = Url::parse(page).map_err(|e| e.to_string())?;
        load_with(app.clone(), url.clone(), None, &X_POST, Some(include_str!("x-post-capture.js"))).await?;
        let mut started = std::time::Instant::now();
        let mut again = CONNECTING.iter();
        let mut patience = again.next();
        let mut state = None;
        for _ in 0..160 {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            if stopped() { break }
            let (send, receive) = oneshot::channel();
            let read = read.clone();
            on_main(app, move |_| X_POST.with(|slot| {
                let view = slot.borrow();
                let Some(view) = view.as_ref() else { return };
                let send = RefCell::new(Some(send));
                let handler = block2::RcBlock::new(move |value: *mut objc2::runtime::AnyObject, _: *mut objc2_foundation::NSError| {
                    let text = unsafe { value.as_ref() }.and_then(|v| v.downcast_ref::<NSString>()).map(|s| s.to_string());
                    if let Some(send) = send.borrow_mut().take() { let _ = send.send(text); }
                });
                unsafe { view.web.evaluateJavaScript_completionHandler(&NSString::from_str(&read), Some(&handler)) };
            })).await?;
            let raw = tokio::time::timeout(std::time::Duration::from_secs(3), receive).await.ok().and_then(Result::ok).flatten();
            if raw.as_deref() == Some("waiting") {
                // Not even the page is there yet. WebKit would wait a minute for a connection that never comes.
                if patience.is_some_and(|limit| started.elapsed() > std::time::Duration::from_millis(*limit)) {
                    let url = url.clone();
                    on_main(app, move |_| X_POST.with(|slot| if let Some(view) = slot.borrow().as_ref() {
                        unsafe { view.web.stopLoading() };
                        load(&view.web, &url);
                    })).await?;
                    started = std::time::Instant::now();
                    patience = again.next();
                }
                continue;
            }
            if let Some(value) = raw.and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok()) {
                state = Some(value);
                break;
            }
        }
        on_main(app, |_| clear_search(&X_POST)).await?;
        let Some(mut state) = state else { return Ok(None) };
        if state["login"] == true { return Err("site-login:x".into()) }
        if state["missing"] == true { return Err("你的 X 账号也看不到这条帖子，它可能已删除、限制了可见范围，或被敏感内容设置隐藏".into()) }
        Ok(Some(state["post"].take()))
    }

    /// Runs one of our scripts in a view and returns the text it answers with.
    async fn run(app: &AppHandle, slot: Slot, source: String) -> Result<Option<String>, String> {
        let (send, receive) = oneshot::channel();
        on_main(app, move |_| slot.with(|slot| {
            let view = slot.borrow();
            let Some(view) = view.as_ref() else { return };
            let send = RefCell::new(Some(send));
            let handler = block2::RcBlock::new(move |value: *mut objc2::runtime::AnyObject, _: *mut objc2_foundation::NSError| {
                let text = unsafe { value.as_ref() }.and_then(|v| v.downcast_ref::<NSString>()).map(|s| s.to_string());
                if let Some(send) = send.borrow_mut().take() { let _ = send.send(text); }
            });
            unsafe { view.web.evaluateJavaScript_completionHandler(&NSString::from_str(&source), Some(&handler)) };
        })).await?;
        Ok(tokio::time::timeout(std::time::Duration::from_secs(5), receive).await.ok().and_then(Result::ok).flatten())
    }

    // The reader's own list of whom they follow, in a view of its own, and only when they ask for it.
    pub async fn x_following(app: &AppHandle, progress: impl Fn(u64)) -> Result<serde_json::Value, String> {
        static BUSY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _lock = BUSY.lock().await;
        let started = std::time::Instant::now();
        load_with(app.clone(), Url::parse("https://x.com/home").map_err(|e| e.to_string())?, None, &X_FOLLOWING, None).await?;
        let mut last = std::time::Instant::now();
        let result = loop {
            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            if let Some(state) = run(app, &X_FOLLOWING, include_str!("x-following.js").into()).await.unwrap_or(None).and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok()) {
                if state["login"] == true { break Err("site-login:x".into()) }
                last = std::time::Instant::now();
                progress(state["count"].as_u64().unwrap_or(0));
                if state["done"] == true { break Ok(state) }
                if started.elapsed().as_secs() > 600 { break Err("读取关注列表超时，请稍后再试".into()) }
            }
            if last.elapsed().as_secs() >= 30 { break Err("X 页面没有响应，请稍后再试".into()) }
        };
        on_main(app, |_| clear_search(&X_FOLLOWING)).await?;
        result
    }

    /// Who wrote the article at `/i/article/<id>`. Its address does not say, and X shows it only to people who are signed in.
    pub async fn x_article_author(app: &AppHandle, id: u64) -> Result<String, String> {
        static BUSY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _lock = BUSY.lock().await;
        load_with(app.clone(), Url::parse(&format!("https://x.com/i/article/{id}")).map_err(|e| e.to_string())?, None, &X_ARTICLE, None).await?;
        let started = std::time::Instant::now();
        let result = loop {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            if let Some(state) = run(app, &X_ARTICLE, include_str!("x-article-author.js").into()).await.unwrap_or(None).and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok()) {
                if state["login"] == true { break Err("site-login:x".into()) }
                if let Some(author) = state["author"].as_str() { break Ok(author.to_owned()) }
            }
            if started.elapsed().as_secs() >= 20 { break Err("x-author".into()) }
        };
        on_main(app, |_| clear_search(&X_ARTICLE)).await?;
        result
    }

    /// Whether somebody is signed in to Zhihu here, without asking Zhihu. Unknown counts as yes, the page then tells.
    async fn zhihu_session(app: &AppHandle) -> Result<bool, String> {
        let (send, receive) = oneshot::channel();
        on_main(app, move |mtm| {
            let send = RefCell::new(Some(send));
            let found = block2::RcBlock::new(move |cookies: std::ptr::NonNull<NSArray<NSHTTPCookie>>| {
                let signed = unsafe { cookies.as_ref() }.iter().any(|cookie| {
                    cookie.name().to_string() == "z_c0" && cookie.domain().to_string().trim_start_matches('.').ends_with("zhihu.com")
                });
                if let Some(send) = send.borrow_mut().take() { let _ = send.send(signed); }
            });
            unsafe { data_store(mtm).httpCookieStore().getAllCookies(&found) };
        }).await?;
        Ok(tokio::time::timeout(std::time::Duration::from_secs(3), receive).await.ok().and_then(Result::ok).unwrap_or(true))
    }

    /// About a second between two steps down a page.
    fn reading_pause() -> std::time::Duration {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |now| now.subsec_micros());
        std::time::Duration::from_millis(900 + u64::from(now % 500))
    }

    // Read a question in a view of its own. A visitor gets the first few answers in full. With the
    // reader's `session` there are more to choose the best from, on the same single page.
    pub async fn topic(app: AppHandle, url: Url, session: bool) -> Result<Option<String>, String> {
        static READER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _lock = READER.lock().await;
        if session && !zhihu_session(&app).await? { return Ok(Some(r#"{"status":"login"}"#.into())) }
        let slot: Slot = if session { &ZHIHU_SESSION } else { &ZHIHU_TOPIC };
        let enough = if session { 10 } else { 20 };
        load_source(app.clone(), url, None, slot).await?;
        let mut best: Option<(usize, String)> = None;
        let (mut ended, mut refused) = (0, 0);
        let mut scroll = tokio::time::Instant::now() + reading_pause();
        let read = tokio::time::timeout(std::time::Duration::from_secs(25), async {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                let Some(raw) = evaluate(&app, slot, false, None).await? else { continue };
                let page: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                let count = page["items"].as_array().map_or(0, Vec::len);
                if count == 0 {
                    // The invitation to sign in can be there before the answers are.
                    if page["status"] == "login" && refused < 48 { refused += 1; continue }
                    return Ok::<_, String>(Some(raw));
                }
                if best.as_ref().is_none_or(|(old, _)| count > *old) {
                    best = Some((count, raw));
                    ended = 0;
                }
                if (!session && page["complete"] == true) || count >= enough || ended >= 4 { return Ok(None) }
                // Looking at the page costs Zhihu nothing. Scrolling asks for more answers, so that goes at the pace of a reader.
                if tokio::time::Instant::now() < scroll { continue }
                let moved = evaluate(&app, slot, true, None).await?;
                if moved.is_some_and(|state| state.contains("false")) { ended += 1 }
                scroll = tokio::time::Instant::now() + reading_pause();
            }
        }).await;
        let path = on_main(&app, move |_| {
            let path = slot.with(|slot| slot.borrow().as_ref().and_then(|view| url_of(unsafe { view.web.URL() }))).map(|url| url.path().to_owned());
            clear_search(slot);
            path
        }).await?;
        if best.is_none() && path.is_some_and(|path| path.starts_with("/account/unhuman")) {
            // The next attempt of a visitor comes as a new one.
            if !session { on_main(&app, |_| VISITOR.with(|visitor| visitor.replace(None)).is_some()).await?; }
            return Ok(Some(r#"{"status":"blocked"}"#.into()));
        }
        match read {
            Ok(Err(error)) => Err(error),
            Ok(Ok(Some(state))) if best.is_none() => Ok(Some(state)),
            _ => Ok(best.map(|(_, raw)| raw)),
        }
    }

    pub async fn results(app: &AppHandle, site: &str, advance: bool) -> Result<Option<String>, String> {
        evaluate(app, source_slot(site)?, advance, None).await
    }

    async fn evaluate(app: &AppHandle, slot: Slot, advance: bool, detail: Option<Url>) -> Result<Option<String>, String> {
        let (send, receive) = oneshot::channel();
        let slot_of = slot;
        on_main(app, move |_| slot.with(|slot| {
            let view = slot.borrow();
            let Some(view) = view.as_ref() else { return };
            // The DOM can be ready while unrelated subresources are still loading.
            if let Some(expected) = &detail {
                let Some(current) = url_of(unsafe { view.web.URL() }) else { return };
                if current.host_str() == Some("www.zhihu.com") && current.path() == "/signin"
                    && matches!(expected.host_str(), Some("www.zhihu.com" | "zhuanlan.zhihu.com")) {
                    let _ = send.send(Some(r#"{"status":"login"}"#.into()));
                    return;
                }
                if current.origin() != expected.origin() || current.path().trim_end_matches('/') != expected.path().trim_end_matches('/') { return }
            }
            let send = RefCell::new(Some(send));
            let handler = block2::RcBlock::new(move |value: *mut objc2::runtime::AnyObject, _: *mut objc2_foundation::NSError| {
                let text = unsafe { value.as_ref() }.and_then(|v| v.downcast_ref::<NSString>()).map(|s| s.to_string());
                if let Some(send) = send.borrow_mut().take() { let _ = send.send(text); }
            });
            let script = NSString::from_str(if detail.is_some() {
                concat!("(mediaFor => (", include_str!("site-detail.js"), "))(", include_str!("site-media.js"), ")")
            } else if view.login {
                r#"document.documentElement?.hasAttribute('data-onebox-resume') ? '{"status":"connected"}'
                    : document.querySelector('[data-onebox-qr]') ? '{"status":"qr"}' : null"#
            } else if advance {
                include_str!("site-scroll.js")
            } else if std::ptr::eq(slot_of, &ZHIHU_TOPIC) || std::ptr::eq(slot_of, &ZHIHU_SESSION) {
                concat!("((mediaFor, whole) => (", include_str!("site-search.js"), "))(", include_str!("site-media.js"), ", true)")
            } else {
                concat!("((mediaFor, whole) => (", include_str!("site-search.js"), "))(", include_str!("site-media.js"), ", false)")
            });
            unsafe { view.web.evaluateJavaScript_completionHandler(&script, Some(&handler)) };
        })).await?;
        Ok(tokio::time::timeout(std::time::Duration::from_secs(3), receive).await.ok().and_then(Result::ok).flatten())
    }

    pub async fn open(app: &AppHandle, url: Url, bounds: Bounds, own: Url) -> Result<(), String> {
        let app = app.clone();
        on_main(&app.clone(), move |mtm| {
            if with_view(|web| {
                if let Some(parent) = unsafe { web.superview() } {
                    web.setFrame(frame(&parent, bounds));
                }
                web.setHidden(false);
                load(web, &url);
            }).is_some() {
                return Ok(());
            }
            let (content, editor) = editor_views(&app).ok_or("找不到编辑器窗口。")?;
            let configuration = unsafe { WKWebViewConfiguration::new(mtm) };
            unsafe { configuration.setWebsiteDataStore(&data_store(mtm)) };
            let web = unsafe {
                WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), frame(&content, bounds), &configuration)
            };
            let delegate = Delegate::new(mtm, app.clone(), own, None, None);
            unsafe {
                web.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
                web.setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            }
            // Above the editor, inside the same content view.
            content.addSubview_positioned_relativeTo(&web, objc2_app_kit::NSWindowOrderingMode::Above, Some(&editor));
            load(&web, &url);
            VIEW.with(|view| *view.borrow_mut() = Some(View { web, _delegate: delegate, login: false }));
            Ok(())
        })
        .await?
    }

    pub async fn bounds(app: &AppHandle, local: bool, bounds: Bounds) -> Result<(), String> {
        on_main(app, move |_| {
            with_page(local, |web| if let Some(parent) = unsafe { web.superview() } { web.setFrame(frame(&parent, bounds)) });
        })
        .await
    }

    pub async fn visible(app: &AppHandle, local: bool, visible: bool) -> Result<(), String> {
        let app = app.clone();
        on_main(&app.clone(), move |_| {
            with_page(local, |web| {
                if !visible {
                    release_focus(&app, web);
                }
                web.setHidden(!visible);
            });
        })
        .await
    }

    pub async fn history(app: &AppHandle, step: i8) -> Result<(), String> {
        on_main(app, move |_| {
            with_view(|web| unsafe { if step < 0 { web.goBack() } else { web.goForward() } });
        })
        .await
    }

    pub async fn reload(app: &AppHandle) -> Result<(), String> {
        on_main(app, |_| { with_view(|web| unsafe { web.reload() }); }).await
    }

    fn discard(app: &AppHandle, local: bool) {
        let Some(view) = (if local { &LOCAL } else { &VIEW }).with(|view| view.borrow_mut().take()) else { return };
        release_focus(app, &view.web);
        unsafe {
            view.web.stopLoading();
            view.web.setNavigationDelegate(None);
            view.web.setUIDelegate(None);
        }
        view.web.removeFromSuperview();
    }

    pub async fn close(app: &AppHandle, local: bool) -> Result<(), String> {
        let app = app.clone();
        on_main(&app.clone(), move |_| discard(&app, local)).await
    }

    /// Runs a local HTML file, with its scripts, in a view of its own: without the sign-ins of the side browser, and
    /// with a storage that is gone afterwards. The system lets it load from its folder and the web, but not read files.
    pub async fn run_local(app: &AppHandle, file: PathBuf, folder: PathBuf, bounds: Bounds, own: Url) -> Result<(), String> {
        let app = app.clone();
        on_main(&app.clone(), move |mtm| {
            discard(&app, true);
            let (content, editor) = editor_views(&app).ok_or("找不到编辑器窗口。")?;
            let configuration = unsafe { WKWebViewConfiguration::new(mtm) };
            unsafe {
                configuration.setWebsiteDataStore(&WKWebsiteDataStore::nonPersistentDataStore(mtm));
                configuration.preferences().setJavaScriptCanOpenWindowsAutomatically(false);
            }
            let web = unsafe { WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), frame(&content, bounds), &configuration) };
            let delegate = Delegate::new(mtm, app.clone(), own, None, Some(folder.clone()));
            let address = |path: &PathBuf, directory: bool| NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&path.to_string_lossy()), directory);
            unsafe {
                web.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
                web.setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            }
            content.addSubview_positioned_relativeTo(&web, objc2_app_kit::NSWindowOrderingMode::Above, Some(&editor));
            unsafe { web.loadFileURL_allowingReadAccessToURL(&address(&file, false), &address(&folder, true)) };
            LOCAL.with(|view| *view.borrow_mut() = Some(View { web, _delegate: delegate, login: false }));
            Ok(())
        })
        .await?
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::Bounds;
    use tauri::{AppHandle, Url};

    const UNSUPPORTED: &str = "当前平台暂不支持侧栏浏览器。";
    pub async fn open(_: &AppHandle, _: Url, _: Bounds, _: Url) -> Result<(), String> { Err(UNSUPPORTED.into()) }
    pub async fn run_local(_: &AppHandle, _: std::path::PathBuf, _: std::path::PathBuf, _: Bounds, _: Url) -> Result<(), String> { Err(UNSUPPORTED.into()) }
    pub async fn bounds(_: &AppHandle, _: bool, _: Bounds) -> Result<(), String> { Ok(()) }
    pub async fn visible(_: &AppHandle, _: bool, _: bool) -> Result<(), String> { Ok(()) }
    pub async fn history(_: &AppHandle, _: i8) -> Result<(), String> { Ok(()) }
    pub async fn reload(_: &AppHandle) -> Result<(), String> { Ok(()) }
    pub async fn close(_: &AppHandle, _: bool) -> Result<(), String> { Ok(()) }
}

#[tauri::command]
pub async fn browser_open(app: AppHandle, url: String, bounds: Bounds) -> Result<(), String> {
    let url = parse(&url)?;
    let own = own_origin(&app);
    platform::open(&app, url, bounds, own).await
}

#[tauri::command]
pub async fn browser_bounds(app: AppHandle, bounds: Bounds) -> Result<(), String> {
    platform::bounds(&app, false, bounds).await
}

/// Hidden, not destroyed: reopening keeps the page and its history.
#[tauri::command]
pub async fn browser_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    platform::visible(&app, false, visible).await
}

#[tauri::command]
pub async fn browser_history(app: AppHandle, step: i8) -> Result<(), String> {
    if step == 0 { return Ok(()) }
    platform::history(&app, step).await
}

#[tauri::command]
pub async fn browser_reload(app: AppHandle) -> Result<(), String> {
    platform::reload(&app).await
}

#[tauri::command]
pub async fn browser_close(app: AppHandle) -> Result<(), String> {
    platform::close(&app, false).await
}

/// Runs a local HTML file in the place of its preview.
#[tauri::command]
pub async fn local_page_open(app: AppHandle, path: String, bounds: Bounds) -> Result<(), String> {
    let (file, folder) = local_page(&path)?;
    let own = own_origin(&app);
    platform::run_local(&app, file, folder, bounds, own).await
}

#[tauri::command]
pub async fn local_page_bounds(app: AppHandle, bounds: Bounds) -> Result<(), String> {
    platform::bounds(&app, true, bounds).await
}

#[tauri::command]
pub async fn local_page_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    platform::visible(&app, true, visible).await
}

#[tauri::command]
pub async fn local_page_close(app: AppHandle) -> Result<(), String> {
    platform::close(&app, true).await
}

#[tauri::command]
pub async fn site_search(app: AppHandle, site: String, query: String, login: Option<Bounds>, question: Option<String>, check: Option<bool>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        // Check the same website store used by search without sending a research query.
        if check == Some(true) {
            let home = match site.as_str() {
                "x" => "https://x.com/home",
                "zhihu" => "https://www.zhihu.com/",
                _ => return Err("未知搜索来源".into()),
            };
            return platform::search(app, &site, parse(home)?, None).await;
        }
        if let Some(id) = question {
            if site != "zhihu" || id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
                return Err("无效的资料链接".into());
            }
            let url = parse(&format!("https://www.zhihu.com/question/{id}"))?;
            if let Some(bounds) = login { return platform::verify(app, url, bounds).await }
            return platform::search(app, &site, url, None).await;
        }
        let address = match (site.as_str(), login.is_some()) {
            ("x", true) => "https://x.com/i/flow/login",
            ("zhihu", true) => "https://www.zhihu.com/signin",
            ("x", false) => "https://x.com/search",
            ("zhihu", false) => "https://www.zhihu.com/search?type=content",
            _ => return Err("未知搜索来源".into()),
        };
        let mut url = parse(address)?;
        if login.is_none() { url.query_pairs_mut().append_pair("q", query.trim()); }
        return platform::search(app, &site, url, login).await;
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = (app, site, query, login, question, check); Err("当前平台不支持站内搜索".into()) }
}

fn source_url(href: &str) -> Result<Url, String> {
    let url = parse(href)?;
    let path = url.path().split('/').skip(1).collect::<Vec<_>>();
    let number = |s: &str| !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit());
    let valid = match (url.host_str(), path.as_slice()) {
        (Some("x.com"), [user, "status", id]) => number(id) && !user.is_empty()
            && user.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
        (Some("www.zhihu.com"), ["zvideo", id]) => number(id),
        (Some("www.zhihu.com"), ["question", question, "answer", id]) => number(question) && number(id),
        (Some("zhuanlan.zhihu.com"), ["p", id]) => number(id),
        _ => false,
    };
    if valid && url.scheme() == "https" && url.port().is_none() && url.username().is_empty()
        && url.password().is_none() && url.query().is_none() && url.fragment().is_none() {
        Ok(url)
    } else {
        Err("无效的资料链接".into())
    }
}

#[tauri::command]
pub async fn site_detail(app: AppHandle, href: String) -> Result<Option<String>, String> {
    let url = source_url(&href)?;
    #[cfg(target_os = "macos")]
    return platform::detail(app, url).await;
    #[cfg(not(target_os = "macos"))]
    { let _ = (app, url); Ok(None) }
}

/// Reads a post in the X session of the search view. `None` when the page did not load.
pub(crate) async fn x_post(app: &AppHandle, page: &str, article: bool, stop: &std::sync::atomic::AtomicBool) -> Result<Option<serde_json::Value>, String> {
    #[cfg(target_os = "macos")]
    return platform::x_post(app, page, article, stop).await;
    #[cfg(not(target_os = "macos"))]
    { let _ = (app, page, article, stop); Ok(None) }
}

pub(crate) async fn x_article_author(app: &AppHandle, id: u64) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    return platform::x_article_author(app, id).await;
    #[cfg(not(target_os = "macos"))]
    { let _ = (app, id); Err("x-author".into()) }
}

/// Whom the signed-in reader follows on X, read from their own Following page.
#[tauri::command]
pub async fn x_following(app: AppHandle, updates: tauri::ipc::Channel<u64>) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "macos")]
    return platform::x_following(&app, move |count| { let _ = updates.send(count); }).await;
    #[cfg(not(target_os = "macos"))]
    { let _ = (app, updates); Err("当前平台不支持读取关注列表".into()) }
}

fn topic_url(href: &str) -> Result<Url, String> {
    let url = parse(href)?;
    let query: Vec<_> = url.query_pairs().collect();
    let valid = url.scheme() == "https" && url.host_str() == Some("www.zhihu.com") && url.port().is_none()
        && url.username().is_empty() && url.password().is_none() && url.fragment().is_none()
        && match url.path().split('/').skip(1).collect::<Vec<_>>().as_slice() {
            ["question", id] => query.is_empty() && !id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit()),
            _ => false,
        };
    if valid { Ok(url) } else { Err("无效的热点链接".into()) }
}

#[tauri::command]
pub async fn zhihu_topic(app: AppHandle, url: String, session: Option<bool>) -> Result<Option<String>, String> {
    let url = topic_url(&url)?;
    #[cfg(target_os = "macos")]
    {
        let raw = platform::topic(app, url.clone(), session.unwrap_or(false)).await?;
        // Pages of answers can be long.
        tauri::async_runtime::spawn_blocking(move || raw.map(|raw| crate::web_page::question(&raw, &url))).await.map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = (app, url, session); Ok(None) }
}

#[tauri::command]
pub async fn site_results(app: AppHandle, site: String, advance: Option<bool>, keyword: Option<String>) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let result = platform::results(&app, &site, advance.unwrap_or(false)).await?;
        let Some(topic) = keyword.as_deref().and_then(crate::source_relevance::Topic::new) else { return Ok(result) };
        result.map(|raw| topic.filter_cards(&site, raw)).transpose()
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = (app, site, advance, keyword); Ok(None) }
}

#[tauri::command]
pub async fn site_search_frame(app: AppHandle, bounds: Option<Bounds>, site: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return platform::search_frame(&app, bounds, site).await;
    #[cfg(not(target_os = "macos"))]
    { let _ = (app, bounds, site); Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_only_html_files_and_only_with_their_folder() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for name in ["a.HTML", "note.md"] { std::fs::write(root.join(name), "x").unwrap() }
        std::fs::create_dir(root.join("folder.html")).unwrap();
        let run = |name: &str| super::local_page(root.join(name).to_str().unwrap());
        assert_eq!(run("a.HTML").unwrap(), (root.join("a.HTML"), root.clone()));
        for name in ["note.md", "folder.html", "missing.html"] { assert!(run(name).is_err(), "{name}") }
    }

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
    fn only_reads_direct_source_permalinks() {
        for valid in ["https://x.com/a/status/3", "https://www.zhihu.com/question/1/answer/2", "https://zhuanlan.zhihu.com/p/42"] {
            assert!(source_url(valid).is_ok());
        }
        for denied in ["https://x.com/home", "https://x.com.fake/a/status/3", "http://x.com/a/status/3",
            "https://user@x.com/a/status/3", "https://x.com/a/status/3?token=a", "https://www.zhihu.com/question/2"] {
            assert!(source_url(denied).is_err());
        }
    }

    #[test]
    fn opens_only_web_addresses() {
        assert!(parse(" https://nsh.dev/ ").is_ok());
        assert!(parse("file:///etc/passwd").is_err());
        assert!(parse("javascript:alert(1)").is_err());
        assert!(parse("nsh.dev").is_err());
    }

    #[test]
    fn reads_topics_only_from_public_zhihu_pages() {
        assert!(topic_url("https://www.zhihu.com/question/2118660103784158077").is_ok());
        for href in ["https://www.zhihu.com/", "https://www.zhihu.com/question/12a", "https://www.zhihu.com/question/12?next=/settings",
            "https://www.zhihu.com/search?type=content&q=a", "https://www.zhihu.com.evil.org/question/12", "http://www.zhihu.com/question/12"] {
            assert!(topic_url(href).is_err(), "{href}");
        }
    }
}
