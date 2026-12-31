// WebView2 and WebKitGTK capture the visible webview. Only the inward-rounded
// preview crop may leave this module, never the surrounding conversation.
use base64::Engine;
use image::DynamicImage;
#[cfg(any(test, windows))]
use image::ImageDecoder;
#[cfg(any(test, target_os = "linux"))]
use image::RgbImage;

pub(super) enum Frame {
    #[cfg(any(test, windows))]
    Png(Vec<u8>),
    #[cfg(any(test, target_os = "linux"))]
    Native(u32, u32, Vec<u8>),
}

fn crop(
    [x, y, w, h]: [f64; 4],
    [vw, vh]: [f64; 2],
    width: u32,
    height: u32,
) -> Result<[u32; 4], String> {
    let sx = width as f64 / vw;
    let sy = height as f64 / vh;
    if width as u64 * height as u64 > 32_000_000
        || !sx.is_finite()
        || !sy.is_finite()
        || (sx - sy).abs() * vw.min(vh) > 2.0
    {
        return Err("Webview size changed or exceeds capture limits.".into());
    }
    let left = (x * sx).ceil() as u32;
    let top = (y * sy).ceil() as u32;
    let right = ((x + w) * sx).floor() as u32;
    let bottom = ((y + h) * sy).floor() as u32;
    if right <= left || bottom <= top || right > width || bottom > height {
        return Err("Preview is outside the visible window.".into());
    }
    Ok([left, top, right - left, bottom - top])
}

pub(super) fn encode(frame: Frame, _rect: [f64; 4], _viewport: [f64; 2]) -> Result<String, String> {
    let mut image = match frame {
        #[cfg(any(test, windows))]
        Frame::Png(bytes) => {
            let decoder = image::codecs::png::PngDecoder::new(std::io::Cursor::new(bytes))
                .map_err(|e| e.to_string())?;
            let (width, height) = decoder.dimensions();
            let [x, y, w, h] = crop(_rect, _viewport, width, height)?;
            DynamicImage::from_decoder(decoder)
                .map_err(|e| e.to_string())?
                .crop_imm(x, y, w, h)
        }
        #[cfg(any(test, target_os = "linux"))]
        Frame::Native(w, h, data) => {
            let pixels = data
                .chunks_exact(4)
                .flat_map(|p| {
                    let [_, r, g, b] = u32::from_ne_bytes([p[0], p[1], p[2], p[3]]).to_be_bytes();
                    [r, g, b]
                })
                .collect();
            DynamicImage::ImageRgb8(RgbImage::from_raw(w, h, pixels).ok_or("Invalid surface")?)
        }
    };
    if image.width() > 1440 || image.height() > 1640 {
        image = image.thumbnail(1440, 1640);
    }
    let rgb = image.into_rgb8();
    for quality in [84, 60] {
        let mut out = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality)
            .encode_image(&rgb)
            .map_err(|e| e.to_string())?;
        if out.len() <= 1_500_000 {
            return Ok(base64::engine::general_purpose::STANDARD.encode(out));
        }
    }
    Err("Preview image exceeds the sharing limit.".into())
}

#[cfg(windows)]
pub(super) fn start(
    controller: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
    tx: tokio::sync::oneshot::Sender<Result<Frame, String>>,
) -> windows::core::Result<()> {
    use webview2_com::{
        CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
    };
    use windows::Win32::{
        Foundation::HGLOBAL,
        System::Com::{
            IStream, StructuredStorage::CreateStreamOnHGlobal, STREAM_SEEK_END, STREAM_SEEK_SET,
        },
    };
    fn read(stream: &IStream) -> Result<Frame, String> {
        let mut len = 0u64;
        // The completed memory stream is still owned by the callback.
        unsafe { stream.Seek(0, STREAM_SEEK_END, Some(&mut len)) }.map_err(|e| e.to_string())?;
        if len == 0 || len > 64 * 1024 * 1024 {
            return Err("Invalid snapshot length.".into());
        }
        let mut bytes = vec![0; len as usize];
        let mut count = 0;
        // Read at most the allocated length. COM reports short reads separately.
        unsafe {
            stream
                .Seek(0, STREAM_SEEK_SET, None)
                .map_err(|e| e.to_string())?;
            stream
                .Read(bytes.as_mut_ptr().cast(), len as u32, Some(&mut count))
                .ok()
                .map_err(|e| e.to_string())?;
        }
        if count as u64 != len {
            return Err("Incomplete snapshot.".into());
        }
        Ok(Frame::Png(bytes))
    }
    // Stay on the controller's apartment. COM releases the backing allocation
    // when the final stream reference drops.
    let stream = unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true)? };
    let copy = stream.clone();
    let done = CapturePreviewCompletedHandler::create(Box::new(move |status| {
        if !tx.is_closed() {
            let _ = tx.send(status.map_err(|e| e.to_string()).and_then(|_| read(&copy)));
        }
        Ok(())
    }));
    unsafe {
        controller.CoreWebView2()?.CapturePreview(
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
            &stream,
            &done,
        )
    }
}

#[cfg(target_os = "linux")]
pub(super) fn start(
    view: webkit2gtk::WebView,
    tx: tokio::sync::oneshot::Sender<Result<Frame, String>>,
    rect: [f64; 4],
    viewport: [f64; 2],
) {
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};
    view.snapshot(
        SnapshotRegion::Visible,
        SnapshotOptions::NONE,
        None::<&webkit2gtk::gio::Cancellable>,
        move |result| {
            if tx.is_closed() {
                return;
            }
            let frame = result.map_err(|e| e.to_string()).and_then(|surface| {
                let surface =
                    cairo::ImageSurface::try_from(surface).map_err(|_| "Expected image surface")?;
                if !matches!(
                    surface.format(),
                    cairo::Format::ARgb32 | cairo::Format::Rgb24
                ) {
                    return Err("Unsupported surface format".into());
                }
                let [x, y, w, h] = crop(
                    rect,
                    viewport,
                    surface.width() as u32,
                    surface.height() as u32,
                )?;
                let stride = surface.stride() as usize;
                let mut data = Vec::with_capacity((w * h * 4) as usize);
                surface
                    .with_data(|bytes| {
                        for row in y..y + h {
                            let start = row as usize * stride + (x * 4) as usize;
                            data.extend_from_slice(&bytes[start..start + (w * 4) as usize]);
                        }
                    })
                    .map_err(|e| e.to_string())?;
                Ok(Frame::Native(w, h, data))
            });
            let _ = tx.send(frame);
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clips_inwards_and_rejects_resize() {
        let r = [1.1, 2.4, 10., 20.];
        assert_eq!(crop(r, [100., 100.], 200, 200).unwrap(), [3, 5, 19, 39]);
        assert!(crop(r, [100., 100.], 200, 180).is_err());
        assert!(crop(r, [100., 100.], 8000, 8000).is_err());
    }
    #[test]
    fn both_formats_share_only_preview_pixels() {
        let rgb = RgbImage::from_fn(80, 60, |x, y| {
            if (10..70).contains(&x) && (10..50).contains(&y) {
                image::Rgb([240, 20, 10])
            } else {
                image::Rgb([0, 0, 255])
            }
        });
        let mut png = std::io::Cursor::new(Vec::new());
        rgb.write_to(&mut png, image::ImageFormat::Png).unwrap();
        for frame in [
            Frame::Png(png.into_inner()),
            Frame::Native(60, 40, 0xfff0140au32.to_ne_bytes().repeat(2400)),
        ] {
            let encoded = encode(frame, [5., 5., 30., 20.], [40., 30.]).unwrap();
            let jpeg = base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .unwrap();
            let rgb = image::load_from_memory(&jpeg).unwrap().into_rgb8();
            assert_eq!(rgb.dimensions(), (60, 40));
            assert!(rgb.pixels().all(|p| p[0] > 230 && p[2] < 20));
        }
    }
}
