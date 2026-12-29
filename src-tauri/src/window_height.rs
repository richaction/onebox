//! Subscriptions are read in a larger window, which gets its size back afterwards, in one movement.
use serde::Serialize;

/// In points, as pages count them. `rise` is how far the top edge went up to make room.
#[derive(Serialize, Debug, PartialEq)]
pub struct Change {
    before: f64,
    after: f64,
    rise: f64,
}

/// From the bottom of the screen up, as AppKit counts: where the window begins and how high it gets.
/// The top edge stays, less `drop`, unless the window would reach below the visible part of the screen.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn fit((bottom, now): (f64, f64), (floor, room): (f64, f64), wanted: f64, drop: f64) -> (f64, Change) {
    // Never less than it is because of a small screen.
    let height = if wanted > now { wanted.min(room.max(now)) } else { wanted };
    let top = bottom + now - drop;
    let start = if height > now { (top - height).max(floor.min(bottom)) } else { top - height };
    (start, Change { before: now, after: height, rise: start + height - top })
}

/// The left edge and the width, in physical pixels like those of `place_window`.
#[derive(serde::Deserialize)]
pub struct Across {
    x: i32,
    width: u32,
}

/// Changes the height, the width or both together, or nothing when the window fills the screen.
#[tauri::command]
pub fn glide_window(window: tauri::WebviewWindow, height: Option<f64>, drop: f64, across: Option<Across>, animated: bool) -> Result<Option<Change>, String> {
    if !(height.is_none_or(|height| (200.0..=20_000.0).contains(&height)) && drop.is_finite()) { return Err("Invalid height".into()) }
    #[cfg(target_os = "macos")]
    {
        use objc2::{msg_send, rc::Retained, runtime::AnyObject};
        if window.is_fullscreen().map_err(|e| e.to_string())? || window.is_maximized().map_err(|e| e.to_string())? { return Ok(None) }
        let native = window.ns_window().map_err(|e| e.to_string())?.cast::<objc2_app_kit::NSWindow>();
        // Commands that are not async run on the main thread, where AppKit has to be called.
        let native = unsafe { native.as_ref() }.ok_or("No window")?;
        let Some(screen) = native.screen() else { return Ok(None) };
        let (mut frame, area) = (native.frame(), screen.visibleFrame());
        let (start, change) = fit((frame.origin.y, frame.size.height), (area.origin.y, area.size.height), height.unwrap_or(frame.size.height), drop);
        frame.origin.y = start;
        frame.size.height = change.after;
        if let Some(Across { x, width }) = across {
            let scale = window.scale_factor().map_err(|e| e.to_string())?;
            frame.origin.x = f64::from(x) / scale;
            frame.size.width = f64::from(width) / scale;
        }
        if animated {
            // SAFETY: the animator stands in for the window and takes the same messages. It returns at once.
            unsafe {
                let animator: Retained<AnyObject> = msg_send![native, animator];
                let _: () = msg_send![&*animator, setFrame: frame, display: true];
            }
        } else { native.setFrame_display(frame, true) }
        Ok(Some(change))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, animated, across.map(|Across { x, width }| (x, width)));
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::{fit, Change};

    #[test]
    fn grows_downwards_and_comes_back_to_where_it_was() {
        let screen = (70.0, 900.0);
        // Room below: the top edge stays.
        assert_eq!(fit((200.0, 700.0), screen, 820.0, 0.0), (80.0, Change { before: 700.0, after: 820.0, rise: 0.0 }));
        assert_eq!(fit((80.0, 820.0), screen, 700.0, 0.0).0, 200.0);
        // Too little below: it goes up by the rest, and down again afterwards.
        let (start, change) = fit((100.0, 700.0), screen, 840.0, 0.0);
        assert_eq!((start, &change), (70.0, &Change { before: 700.0, after: 840.0, rise: 110.0 }));
        assert_eq!(fit((start, change.after), screen, change.before, change.rise).0, 100.0);
        // No more than the screen has, and nothing at all where it is full already.
        assert_eq!(fit((100.0, 700.0), screen, 2000.0, 0.0).1.after, 900.0);
        assert_eq!(fit((70.0, 900.0), screen, 1040.0, 0.0), (70.0, Change { before: 900.0, after: 900.0, rise: 0.0 }));
    }
}
