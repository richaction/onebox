//! Moves the window from the moment its bar is pressed. Asking the page first, as Tauri's drag regions do, takes a
//! round trip in which a trackpad drag is already under way, and a second drag soon after the first counts as a
//! double click there and does not move the window at all.
use serde::Deserialize;

/// Where a press moves the window, in CSS pixels of the page.
#[derive(Deserialize, Clone, Copy, Debug)]
pub struct Area {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl Area {
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.left && x < self.right && y >= self.top && y < self.bottom
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::Area;
    use block2::RcBlock;
    use objc2::{rc::Retained, runtime::NSObjectProtocol, ClassType};
    use objc2_app_kit::{NSControl, NSEvent, NSEventMask, NSEventModifierFlags, NSEventType, NSWindow};
    use objc2_foundation::NSPoint;
    use std::{cell::RefCell, ptr::NonNull};

    #[derive(Default)]
    struct State {
        armed: Option<(isize, Area)>,
        monitored: bool,
        // The second press of a double click. It moves the window only once the pointer moves.
        repeated: Option<(isize, NSPoint, Retained<NSEvent>)>,
    }
    thread_local!(static STATE: RefCell<State> = RefCell::default());

    fn pressed(event: &NSEvent, window: &NSWindow) {
        let number = window.windowNumber();
        let at = event.locationInWindow();
        let armed = STATE.with_borrow_mut(|state| {
            state.repeated = None;
            state.armed.filter(|(owner, _)| *owner == number)
        });
        let Some((_, area)) = armed else { return };
        let Some(content) = window.contentView() else { return };
        if event.modifierFlags().contains(NSEventModifierFlags::Control) || !area.contains(at.x, content.bounds().size.height - at.y) {
            return;
        }
        // The page also reaches below the close, minimize and zoom buttons.
        let hit = unsafe { content.superview() }.and_then(|frame| frame.hitTest(at));
        if hit.is_some_and(|view| view.isKindOfClass(NSControl::class())) {
            return;
        }
        if event.clickCount() > 1 {
            let event = unsafe { Retained::retain(std::ptr::from_ref(event).cast_mut()) };
            STATE.with_borrow_mut(|state| state.repeated = event.map(|event| (number, at, event)));
        } else {
            window.performWindowDragWithEvent(event);
        }
    }

    fn observe(event: &NSEvent, window: &NSWindow) {
        match event.r#type() {
            NSEventType::LeftMouseDown => pressed(event, window),
            NSEventType::LeftMouseDragged => {
                let now = event.locationInWindow();
                let start = STATE.with_borrow_mut(|state| {
                    state.repeated.take_if(|(owner, from, _)| *owner == window.windowNumber() && (now.x - from.x).hypot(now.y - from.y) >= 3.0)
                });
                if let Some((.., press)) = start {
                    window.performWindowDragWithEvent(&press);
                }
            }
            _ => STATE.with_borrow_mut(|state| state.repeated = None),
        }
    }

    /// Main thread only.
    pub fn arm(window: &NSWindow, area: Option<Area>) {
        let monitored = STATE.with_borrow_mut(|state| {
            state.armed = area.map(|area| (window.windowNumber(), area));
            std::mem::replace(&mut state.monitored, true)
        });
        if monitored {
            return;
        }
        let handler = RcBlock::new(|event: NonNull<NSEvent>| {
            let mtm = objc2::MainThreadMarker::new();
            let current = unsafe { event.as_ref() };
            if let Some(window) = mtm.and_then(|mtm| current.window(mtm)) {
                observe(current, &window);
            }
            // The page still gets the press, for example to close an open menu.
            event.as_ptr()
        });
        let mask = NSEventMask::LeftMouseDown | NSEventMask::LeftMouseDragged | NSEventMask::LeftMouseUp;
        // It stays for as long as the app runs.
        std::mem::forget(unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &handler) });
    }
}

/// The page says where the pointer is over an empty part of a window bar, or that it left it.
#[tauri::command]
pub fn arm_window_drag(window: tauri::WebviewWindow, area: Option<Area>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let native = window.ns_window().map_err(|e| e.to_string())?.cast::<objc2_app_kit::NSWindow>();
        // Commands that are not async run on the main thread, where AppKit has to be called.
        mac::arm(unsafe { native.as_ref() }.ok_or("No window")?, area);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, area);
        Err("Not supported".into())
    }
}

#[cfg(test)]
mod tests {
    use super::Area;

    #[test]
    fn covers_only_the_empty_part_of_the_bar() {
        let area = Area { left: 120.0, top: 4.0, right: 800.0, bottom: 32.0 };
        assert!(area.contains(120.0, 4.0) && area.contains(799.0, 31.0));
        assert!(!area.contains(119.0, 10.0) && !area.contains(800.0, 10.0) && !area.contains(300.0, 3.0) && !area.contains(300.0, 32.0));
    }
}
