use objc2::{rc::Retained, runtime::ProtocolObject, AnyThread};
use objc2_app_kit::{
    NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSPasteboard, NSPasteboardItem,
    NSPasteboardTypePNG, NSPasteboardTypeTIFF, NSPasteboardWriting,
};
use objc2_foundation::{NSArray, NSData, NSDictionary, NSString, NSURL};
use std::{path::PathBuf, sync::Mutex};

static WRITE: Mutex<()> = Mutex::new(());

fn write_objects(
    board: &NSPasteboard,
    items: &NSArray<ProtocolObject<dyn NSPasteboardWriting>>,
    expected_change_count: Option<isize>,
) -> Result<isize, String> {
    let _locked = WRITE.lock().map_err(|err| err.to_string())?;
    if expected_change_count.is_some_and(|count| count != board.changeCount()) {
        return Err("系统剪贴板已更新".into());
    }
    board.clearContents();
    if !board.writeObjects(items) {
        return Err("无法写入系统剪贴板".into());
    }
    Ok(board.changeCount())
}

pub(crate) fn write_files_to_pasteboard(
    board: &NSPasteboard,
    sources: &[PathBuf],
) -> Result<isize, String> {
    let urls = sources
        .iter()
        .map(|source| {
            let path = source.to_str().ok_or("无效文件名")?;
            Ok(NSURL::fileURLWithPath_isDirectory(
                &NSString::from_str(path),
                source.is_dir(),
            ))
        })
        .collect::<Result<Vec<_>, &str>>()?;
    let objects: Vec<_> = urls
        .iter()
        .map(|url| ProtocolObject::from_ref(&**url))
        .collect();
    write_objects(board, &NSArray::from_slice(&objects), None)
}

pub(crate) fn write_article_to_pasteboard(
    board: &NSPasteboard,
    html: &str,
    text: &str,
) -> Result<(), String> {
    use objc2_app_kit::{NSPasteboardTypeHTML, NSPasteboardTypeString};
    let item = NSPasteboardItem::new();
    let markup = NSString::from_str(&format!(r#"<meta charset="utf-8">{html}"#));
    if !item.setString_forType(&markup, unsafe { NSPasteboardTypeHTML })
        || !item.setString_forType(&NSString::from_str(text), unsafe { NSPasteboardTypeString })
    {
        return Err("无法准备公众号富文本".into());
    }
    write_objects(
        board,
        &NSArray::from_slice(&[ProtocolObject::from_ref(&*item)]),
        None,
    )?;
    Ok(())
}

pub(crate) fn write_image_to_pasteboard(
    board: &NSPasteboard,
    bytes: &[u8],
    expected_change_count: isize,
) -> Result<isize, String> {
    let item = image_pasteboard_item(bytes)?;
    let items = NSArray::from_slice(&[ProtocolObject::from_ref(&*item)]);
    write_objects(board, &items, Some(expected_change_count))
}

/// The files that were copied, in order. A web page receives only their names and contents.
#[tauri::command]
pub async fn clipboard_paths() -> Result<Vec<PathBuf>, String> {
    tokio::task::spawn_blocking(|| {
        objc2::rc::autoreleasepool(|_| {
            crate::workspace::read_clipboard_paths(&NSPasteboard::generalPasteboard(), None)
        })
    })
    .await
    .map_err(|err| err.to_string())?
    .map(Option::unwrap_or_default)
}

/// Changes whenever anything is copied, in any app.
#[tauri::command]
pub fn clipboard_stamp() -> isize {
    NSPasteboard::generalPasteboard().changeCount()
}

fn image_pasteboard_item(bytes: &[u8]) -> Result<Retained<NSPasteboardItem>, String> {
    let original = NSData::with_bytes(bytes);
    let tiff = NSImage::initWithData(NSImage::alloc(), &original)
        .and_then(|image| image.TIFFRepresentation())
        .ok_or("无法读取图片数据")?;
    let png = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        original
    } else {
        let bitmap = NSBitmapImageRep::imageRepWithData(&tiff).ok_or("无法读取图片数据")?;
        // Empty encoding properties select AppKit's defaults.
        unsafe {
            bitmap.representationUsingType_properties(
                NSBitmapImageFileType::PNG,
                &NSDictionary::new(),
            )
        }
        .ok_or("无法编码图片")?
    };
    let item = NSPasteboardItem::new();
    if !item.setData_forType(&png, unsafe { NSPasteboardTypePNG })
        || !item.setData_forType(&tiff, unsafe { NSPasteboardTypeTIFF })
    {
        return Err("无法复制图片到系统剪贴板".into());
    }
    Ok(item)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn copies_chinese_article_markup_and_plain_text() {
        use objc2_app_kit::{NSPasteboardTypeHTML, NSPasteboardTypeString};
        objc2::rc::autoreleasepool(|_| {
            let board = NSPasteboard::pasteboardWithUniqueName();
            write_article_to_pasteboard(&board, "<p>正文</p>", "正文").unwrap();
            assert!(board
                .stringForType(unsafe { NSPasteboardTypeHTML })
                .unwrap()
                .to_string()
                .contains("<p>正文</p>"));
            assert_eq!(
                board
                    .stringForType(unsafe { NSPasteboardTypeString })
                    .unwrap()
                    .to_string(),
                "正文"
            );
        });
    }

    #[test]
    fn copies_image_pixels_in_both_clipboard_formats() {
        let mut png = Cursor::new(Vec::new());
        let pixels = image::RgbaImage::from_pixel(2, 1, image::Rgba([18, 100, 200, 192]));
        pixels.write_to(&mut png, image::ImageFormat::Png).unwrap();

        objc2::rc::autoreleasepool(|_| {
            let item = image_pasteboard_item(png.get_ref()).unwrap();
            let data = item.dataForType(unsafe { NSPasteboardTypePNG }).unwrap();
            assert_eq!(&data.to_vec(), png.get_ref());
            let tiff = item.dataForType(unsafe { NSPasteboardTypeTIFF }).unwrap();
            assert!(NSBitmapImageRep::imageRepWithData(&tiff).is_some());
        });
    }

    #[test]
    fn rasterizes_svg_for_the_clipboard() {
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8"><rect width="12" height="8" fill="red"/></svg>"#;
        objc2::rc::autoreleasepool(|_| {
            let item = image_pasteboard_item(svg).unwrap();
            let data = item.dataForType(unsafe { NSPasteboardTypePNG }).unwrap();
            let image =
                image::load_from_memory_with_format(&data.to_vec(), image::ImageFormat::Png)
                    .unwrap();
            assert_eq!((image.width(), image.height()), (12, 8));
        });
    }
}
