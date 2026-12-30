//! Reading an article beside its list takes a wider window, which gets its width back afterwards, in one movement.

/// Moves the left edge and changes the width, in physical pixels like those of `place_window`. Its top and its height
/// stay. False when the window fills the screen and keeps its size.
#[tauri::command]
pub fn glide_window(window: tauri::WebviewWindow, x: i32, width: u32, animated: bool) -> Result<bool, String> {
    if !(200..=40_000).contains(&width) { return Err("Invalid width".into()) }
    #[cfg(target_os = "macos")]
    {
        use objc2::{msg_send, rc::Retained, runtime::AnyObject};
        if window.is_fullscreen().map_err(|e| e.to_string())? || window.is_maximized().map_err(|e| e.to_string())? { return Ok(false) }
        let native = window.ns_window().map_err(|e| e.to_string())?.cast::<objc2_app_kit::NSWindow>();
        // Commands that are not async run on the main thread, where AppKit has to be called.
        let native = unsafe { native.as_ref() }.ok_or("No window")?;
        let mut frame = native.frame();
        let scale = window.scale_factor().map_err(|e| e.to_string())?;
        frame.origin.x = f64::from(x) / scale;
        frame.size.width = f64::from(width) / scale;
        if animated {
            // SAFETY: the animator stands in for the window and takes the same messages. It returns at once.
            unsafe {
                let animator: Retained<AnyObject> = msg_send![native, animator];
                let _: () = msg_send![&*animator, setFrame: frame, display: true];
            }
        } else { native.setFrame_display(frame, true) }
        Ok(true)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, x, animated);
        Ok(false)
    }
}
