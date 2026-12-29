//! The menu WebKit shows on selected text searches with the engine chosen in macOS, often Baidu on a Chinese system.
//! This turns that one item into a Google search, in the editor and in the side browser alike.
use tauri::Url;

fn address(text: &str) -> Option<Url> {
    let query = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let query: String = query.chars().take(500).collect();
    (!query.is_empty()).then(|| Url::parse_with_params("https://www.google.com/search", [("q", query)]).ok())?
}

/// WebKit names the engine in the title, so its language is that of the rest of the menu.
fn title(current: &str) -> &'static str {
    if current.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)) { "用 Google 搜索" } else { "Search with Google" }
}

pub use mac::install;

mod mac {
    use super::{address, title};
    use block2::RcBlock;
    use objc2::{
        define_class, ffi, msg_send, rc::Retained,
        runtime::{AnyObject, Imp, Sel},
        sel, ClassType, MainThreadMarker, MainThreadOnly,
    };
    use objc2_app_kit::{NSEvent, NSMenu, NSMenuItem};
    use objc2_foundation::{NSObject, NSString};
    use objc2_web_kit::WKWebView;
    use std::sync::OnceLock;

    type WillOpen = unsafe extern "C-unwind" fn(&WKWebView, Sel, &NSMenu, &NSEvent);
    static ORIGINAL: OnceLock<WillOpen> = OnceLock::new();

    // The selection of the page or of a field in it, followed into frames of the same origin.
    const SELECTED: &str = r#"(() => {
        const read = doc => {
            const active = doc.activeElement
            try { if (active?.contentDocument) { const inner = read(active.contentDocument); if (inner) return inner } } catch {}
            const text = String(doc.getSelection() ?? '')
            if (text.trim()) return text
            try { return active?.value?.slice(active.selectionStart, active.selectionEnd) ?? '' } catch { return '' }
        }
        return read(document)
    })()"#;

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "OneboxWebSearch"]
        struct Search;

        impl Search {
            #[unsafe(method(search:))]
            fn search(&self, item: &NSMenuItem) {
                let Some(web) = item.representedObject().and_then(|web| web.downcast::<WKWebView>().ok()) else { return };
                let open = RcBlock::new(|value: *mut AnyObject, _error: *mut objc2_foundation::NSError| {
                    let text = unsafe { value.as_ref() }.and_then(|value| value.downcast_ref::<NSString>()).map(|text| text.to_string());
                    if let Some(url) = text.and_then(|text| address(&text)) {
                        std::thread::spawn(move || { let _ = open::that(url.as_str()); });
                    }
                });
                unsafe { web.evaluateJavaScript_completionHandler(&NSString::from_str(SELECTED), Some(&open)) };
            }
        }
    );

    thread_local!(static SEARCH: Retained<Search> = {
        let mtm = MainThreadMarker::new().expect("menus open on the main thread");
        unsafe { msg_send![Search::alloc(mtm), init] }
    });

    unsafe extern "C-unwind" fn will_open(web: &WKWebView, selector: Sel, menu: &NSMenu, event: &NSEvent) {
        for item in menu.itemArray().iter() {
            // SAFETY: NSMenuItem conforms to NSUserInterfaceItemIdentification.
            let identifier: Option<Retained<NSString>> = unsafe { msg_send![&*item, identifier] };
            if identifier.is_none_or(|name| name.to_string() != "WKMenuItemIdentifierSearchWeb") { continue }
            item.setTitle(&NSString::from_str(title(&item.title().to_string())));
            SEARCH.with(|search| unsafe {
                item.setRepresentedObject(Some(web));
                item.setTarget(Some(search));
                item.setAction(Some(sel!(search:)));
            });
        }
        if let Some(original) = ORIGINAL.get() { unsafe { original(web, selector, menu, event) } }
    }

    /// Covers every web view of the app, because wry's view and the side browser's are both this class.
    pub fn install() {
        let selector = sel!(willOpenMenu:withEvent:);
        let class = WKWebView::class();
        let Some(method) = class.instance_method(selector) else { return };
        // SAFETY: both functions have the signature of -[NSView willOpenMenu:withEvent:].
        unsafe {
            if ORIGINAL.set(std::mem::transmute::<Imp, WillOpen>(method.implementation())).is_err() { return }
            ffi::class_replaceMethod(class as *const _ as *mut _, selector, std::mem::transmute::<WillOpen, Imp>(will_open), ffi::method_getTypeEncoding(method));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{address, title};

    #[test]
    fn searches_google_for_the_selected_words() {
        assert_eq!(address(" sccache\n 编译 & 缓存 ").unwrap().as_str(), "https://www.google.com/search?q=sccache+%E7%BC%96%E8%AF%91+%26+%E7%BC%93%E5%AD%98");
        assert!(address(" \n").is_none());
        assert_eq!((title("用Baidu搜索"), title("Search with Baidu")), ("用 Google 搜索", "Search with Google"));
    }
}
