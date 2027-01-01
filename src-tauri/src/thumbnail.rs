//! Small versions of photos for the gallery. A tile is a few hundred pixels wide, while a photo
//! decodes to some 50 MB, which the web view would otherwise do again and again while scrolling.

/// The shorter side in pixels: enough for the largest tile on a Retina display.
#[cfg(target_os = "macos")]
const SHORT_SIDE: f64 = 800.;

/// The same for the list of notes.
#[cfg(target_os = "macos")]
const LIST_SIDE: f64 = 160.;

/// A smaller JPEG or PNG of the photo. None when the original is small enough, moves, or cannot be
/// read here, and should be shown itself.
#[cfg(target_os = "macos")]
pub(crate) fn thumbnail(bytes: &[u8]) -> Option<Vec<u8>> {
    smaller(bytes, SHORT_SIDE, false)
}

/// A tiny version for the list of notes, which shows an animated image by its first frame.
#[cfg(target_os = "macos")]
pub(crate) fn still(bytes: &[u8]) -> Option<Vec<u8>> {
    smaller(bytes, LIST_SIDE, true)
}

#[cfg(target_os = "macos")]
fn smaller(bytes: &[u8], short_side: f64, still: bool) -> Option<Vec<u8>> {
    use objc2_core_foundation::{CFBoolean, CFData, CFDictionary, CFMutableData, CFNumber, CFString, CFType};
    use objc2_core_graphics::{CGImage, CGImageAlphaInfo};
    use objc2_image_io::{
        kCGImageDestinationLossyCompressionQuality, kCGImagePropertyPixelHeight, kCGImagePropertyPixelWidth,
        kCGImageSourceCreateThumbnailFromImageAlways, kCGImageSourceCreateThumbnailWithTransform,
        kCGImageSourceThumbnailMaxPixelSize, CGImageDestination, CGImageSource,
    };

    objc2::rc::autoreleasepool(|_| unsafe {
        let source = CGImageSource::with_data(&CFData::from_bytes(bytes), None)?;
        // Animated images keep moving in the gallery.
        let moves = source.count() > 1;
        if source.count() == 0 || (moves && !still) {
            return None;
        }
        let properties = source.properties_at_index(0, None)?;
        // ImageIO documents string keys, and numbers for both sizes.
        let properties = properties.cast_unchecked::<CFString, CFType>();
        let side = |key: &CFString| properties.get(key)?.downcast::<CFNumber>().ok()?.as_f64();
        let (width, height) = (side(kCGImagePropertyPixelWidth)?, side(kCGImagePropertyPixelHeight)?);
        let (short, long) = (width.min(height), width.max(height));
        if !moves && short < short_side * 1.25 {
            return None;
        }
        // A panorama still has to fill the height of its tile.
        let longest = (short_side.min(short) * long / short).min(2400.).round();
        let options = CFDictionary::<CFString, CFType>::from_slices(
            &[kCGImageSourceCreateThumbnailFromImageAlways, kCGImageSourceCreateThumbnailWithTransform, kCGImageSourceThumbnailMaxPixelSize],
            &[CFBoolean::new(true).as_ref(), CFBoolean::new(true).as_ref(), CFNumber::new_f64(longest).as_ref()],
        );
        let image = source.thumbnail_at_index(0, Some(options.as_opaque()))?;
        let opaque = matches!(CGImage::alpha_info(Some(&image)),
            CGImageAlphaInfo::None | CGImageAlphaInfo::NoneSkipFirst | CGImageAlphaInfo::NoneSkipLast);
        let data = CFMutableData::new(None, 0)?;
        let kind = CFString::from_static_str(if opaque { "public.jpeg" } else { "public.png" });
        let destination = CGImageDestination::with_data(&data, &kind, 1, None)?;
        let quality = CFDictionary::<CFString, CFType>::from_slices(
            &[kCGImageDestinationLossyCompressionQuality], &[CFNumber::new_f64(0.85).as_ref()]);
        destination.add_image(&image, Some(quality.as_opaque()));
        destination.finalize().then(|| data.to_vec())
    })
}

/// Width and height in pixels as the picture is seen, after the turn a camera noted.
#[cfg(target_os = "macos")]
pub(crate) fn dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    use objc2_core_foundation::{CFData, CFNumber, CFString, CFType};
    use objc2_image_io::{kCGImagePropertyOrientation, kCGImagePropertyPixelHeight, kCGImagePropertyPixelWidth, CGImageSource};

    objc2::rc::autoreleasepool(|_| unsafe {
        let source = CGImageSource::with_data(&CFData::from_bytes(bytes), None)?;
        let properties = source.properties_at_index(0, None)?;
        let properties = properties.cast_unchecked::<CFString, CFType>();
        let number = |key: &CFString| properties.get(key)?.downcast::<CFNumber>().ok()?.as_f64();
        let (width, height) = (number(kCGImagePropertyPixelWidth)? as u32, number(kCGImagePropertyPixelHeight)? as u32);
        Some(if number(kCGImagePropertyOrientation).unwrap_or(1.) >= 5. { (height, width) } else { (width, height) })
    })
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn dimensions(_bytes: &[u8]) -> Option<(u32, u32)> {
    None
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn thumbnail(_bytes: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn still(_bytes: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::{dimensions, still, thumbnail};

    fn png(width: u32, height: u32, alpha: u8) -> Vec<u8> {
        let mut bytes = Vec::new();
        image::RgbaImage::from_fn(width, height, |x, y| image::Rgba([x as u8, y as u8, 90, alpha]))
            .write_to(&mut std::io::Cursor::new(&mut bytes), image::ImageFormat::Png).unwrap();
        bytes
    }

    #[test]
    fn shrinks_large_photos_and_leaves_the_rest_alone() {
        // Transparency survives, so this stays a PNG that can be measured here.
        let small = thumbnail(&png(3000, 2000, 120)).unwrap();
        let read = image::load_from_memory(&small).unwrap();
        assert_eq!((read.width(), read.height()), (1200, 800));
        assert!(read.to_rgba8().pixels().all(|pixel| pixel[3] < 255));
        assert_eq!(thumbnail(&png(900, 2600, 255)), None);
        assert_eq!(thumbnail(b"<svg xmlns='http://www.w3.org/2000/svg'/>"), None);
        assert_eq!(thumbnail(b""), None);
        assert_eq!(dimensions(&png(900, 260, 255)), Some((900, 260)));
        assert_eq!(dimensions(b""), None);
    }

    #[test]
    fn shows_an_animated_image_by_its_first_frame_in_the_list() {
        // Two frames of one pixel, in red and blue.
        let frame = |color: u8| [b"\x2c\0\0\0\0\x01\0\x01\0\0\x02\x02".as_slice(), &[color, 1, 0]].concat();
        let gif = [b"GIF89a\x01\0\x01\0\x80\0\0\xff\0\0\0\0\xff".to_vec(), frame(0x44), frame(0x4c), vec![0x3b]].concat();
        assert_eq!(thumbnail(&gif), None);
        let first = still(&gif).unwrap();
        // One picture, and no longer a GIF.
        assert!(!first.starts_with(b"GIF"));
        assert_eq!(dimensions(&first), Some((1, 1)));
        assert_eq!(dimensions(&still(&png(900, 600, 255)).unwrap()), Some((240, 160)));
        assert_eq!(still(&png(60, 40, 255)), None);
    }

    /// `ONEBOX_PHOTOS=<folder> cargo test --release -- --ignored --nocapture times_photos`
    #[test]
    #[ignore]
    fn times_photos() {
        for entry in std::fs::read_dir(std::env::var("ONEBOX_PHOTOS").unwrap()).unwrap().flatten() {
            let Ok(bytes) = std::fs::read(entry.path()) else { continue };
            let start = std::time::Instant::now();
            let small = thumbnail(&bytes);
            println!("{} KB -> {:?} KB in {:?}", bytes.len() / 1024, small.map(|small| small.len() / 1024), start.elapsed());
        }
    }
}
