use flate2::{bufread::ZlibDecoder, write::ZlibEncoder, Compression};
use std::io::{self, Read};

const MIB: usize = 1024 * 1024;
pub(crate) const DOCUMENT_LIMIT: u64 = 32 * MIB as u64;
pub(crate) const INPUT_LIMIT: usize = 32 * MIB;
const IMAGE_LIMIT: usize = 8 * MIB;

// Repack only the zlib stream. Even the original PNG row filters stay intact.
// Copy every other chunk verbatim, including ICC profiles, EXIF and transparency.
fn repack_png(bytes: &[u8]) -> Option<Vec<u8>> {
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return None;
    }
    let mut offset = 8;
    let mut data = Vec::new();
    let mut start = None;
    let mut end = 0;
    while offset < bytes.len() {
        let header = bytes.get(offset..offset + 8)?;
        let len = u32::from_be_bytes(header[..4].try_into().ok()?) as usize;
        let next = offset.checked_add(12)?.checked_add(len)?;
        let chunk = bytes.get(offset..next)?;
        match &header[4..8] {
            b"acTL" => return None,
            b"IDAT" => {
                if start.is_some() && offset != end {
                    return None;
                }
                let crc = u32::from_be_bytes(chunk[len + 8..].try_into().ok()?);
                if crc32fast::hash(&chunk[4..len + 8]) != crc {
                    return None;
                }
                start.get_or_insert(offset);
                end = next;
                data.extend_from_slice(&chunk[8..len + 8]);
            }
            b"IEND" => break,
            _ => {}
        }
        offset = next;
    }
    let start = start?;
    let mut decoder = ZlibDecoder::new(data.as_slice());
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::best());
    // Bound work for unusually large bitmaps without allocating a decoded image.
    let max_inflated = 128 * MIB as u64;
    let inflated = io::copy(&mut decoder.by_ref().take(max_inflated + 1), &mut encoder).ok()?;
    if inflated > max_inflated || decoder.total_in() != data.len() as u64 {
        return None;
    }
    let packed = encoder.finish().ok()?;
    if packed.len() + 12 >= end - start {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() - (end - start) + packed.len() + 12);
    out.extend_from_slice(&bytes[..start]);
    out.extend_from_slice(&(packed.len() as u32).to_be_bytes());
    out.extend_from_slice(b"IDAT");
    out.extend_from_slice(&packed);
    out.extend_from_slice(&crc32fast::hash(&out[start + 4..]).to_be_bytes());
    out.extend_from_slice(&bytes[end..]);
    Some(out)
}

pub(crate) fn prepare(input: impl Read) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    input
        .take(INPUT_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > INPUT_LIMIT {
        return Err("单张原图超过 32 MiB，请选择其他图片或使用链接".into());
    }
    // Paste waits for this result. Preserve the original bytes (and asset hash)
    // unless lossless compression is needed to fit the single-image limit.
    if bytes.len() <= IMAGE_LIMIT {
        return Ok(bytes);
    }
    repack_png(&bytes)
        .filter(|packed| packed.len() <= IMAGE_LIMIT)
        .ok_or_else(|| "保留原画质后单张仍超过 8 MiB，请选择其他图片或使用链接".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn chunk(file: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
        file.extend_from_slice(&(data.len() as u32).to_be_bytes());
        let start = file.len();
        file.extend_from_slice(kind);
        file.extend_from_slice(data);
        file.extend_from_slice(&crc32fast::hash(&file[start..]).to_be_bytes());
    }

    fn uncompressed_png(height: u32) -> (Vec<u8>, Vec<u8>, usize) {
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut header = [0, 0, 2, 0, 0, 0, 0, 0, 8, 6, 0, 0, 0];
        header[4..8].copy_from_slice(&height.to_be_bytes());
        chunk(&mut png, b"IHDR", &header);
        chunk(&mut png, b"sRGB", &[0]);
        chunk(&mut png, b"tEXt", b"Description\0Original screenshot");
        let start = png.len();
        let mut row = vec![0];
        for i in 0..512 {
            row.extend_from_slice(&[190, 65, 20, (i % 256) as u8]);
        }
        let pixels = row.repeat(height as usize);
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::none());
        encoder.write_all(&pixels).unwrap();
        let data = encoder.finish().unwrap();
        for segment in data.chunks(65536) {
            chunk(&mut png, b"IDAT", segment);
        }
        chunk(&mut png, b"IEND", &[]);
        (png, pixels, start)
    }

    #[test]
    fn keeps_compressible_png_bytes_when_already_within_limit() {
        let (png, _, _) = uncompressed_png(768);
        assert!(png.len() > MIB && png.len() <= IMAGE_LIMIT);
        assert_eq!(prepare(png.as_slice()).unwrap(), png);
    }

    #[test]
    fn optimizes_an_oversized_rgba_png_without_changing_rows_or_metadata() {
        let (png, pixels, start) = uncompressed_png(4096);
        assert!(png.len() > IMAGE_LIMIT);
        let optimized = prepare(png.as_slice()).unwrap();
        assert!(optimized.len() <= IMAGE_LIMIT);
        assert!(optimized.starts_with(&png[..start]));
        assert!(optimized.ends_with(&png[png.len() - 12..]));
        let length = u32::from_be_bytes(optimized[start..start + 4].try_into().unwrap()) as usize;
        let mut recovered = Vec::new();
        ZlibDecoder::new(&optimized[start + 8..start + 8 + length])
            .read_to_end(&mut recovered)
            .unwrap();
        assert_eq!(pixels, recovered);
        #[cfg(target_os = "macos")]
        assert_eq!(
            image::load_from_memory(&png).unwrap().to_rgba8(),
            image::load_from_memory(&optimized).unwrap().to_rgba8()
        );
    }

    #[test]
    fn preserves_non_png_bytes_and_enforces_single_image_limits() {
        let mut gif = vec![0; 2 * MIB];
        gif[..6].copy_from_slice(b"GIF89a");
        assert_eq!(prepare(gif.as_slice()).unwrap(), gif);
        assert!(prepare(io::repeat(1).take(IMAGE_LIMIT as u64 + 1))
            .unwrap_err()
            .contains("8 MiB"));
        assert!(prepare(io::repeat(1).take(INPUT_LIMIT as u64 + 1))
            .unwrap_err()
            .contains("32 MiB"));
    }
}
