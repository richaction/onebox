use super::{media_url, Source, Task};
use serde_json::Value;
use std::ffi::{c_char, c_void, CStr, CString};

extern "C" {
    fn ob_resolve_public_player(
        url: *const c_char,
        cancelled: extern "C" fn(*mut c_void) -> bool,
        context: *mut c_void,
    ) -> *mut c_char;
    fn ob_free_player_result(result: *mut c_char);
}

extern "C" fn cancelled(context: *mut c_void) -> bool {
    // The Objective-C function uses this pointer synchronously on the calling thread.
    let task = unsafe { &*context.cast::<&dyn Task>() };
    task.cancelled()
}

pub(super) fn resolve(url: &str, task: &dyn Task) -> Option<Source> {
    let url = CString::new(url).ok()?;
    let context = std::ptr::from_ref(&task).cast_mut().cast();
    let ptr = unsafe { ob_resolve_public_player(url.as_ptr(), cancelled, context) };
    if ptr.is_null() {
        return None;
    }
    let value = unsafe {
        let value = serde_json::from_slice::<Value>(CStr::from_ptr(ptr).to_bytes());
        ob_free_player_result(ptr);
        value.ok()?
    };
    Some(Source {
        animated_gif: false,
        media: media_url(&value["media"])?,
        title: value["title"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("抖音视频")
            .into(),
        cover: media_url(&value["cover"]),
    })
}
