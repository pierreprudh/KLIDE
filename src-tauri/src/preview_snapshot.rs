#[cfg(any(test, windows, target_os = "linux"))]
mod portable;
static CAPTURE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
#[tauri::command]
pub async fn preview_snapshot(
    webview: tauri::Webview,
    token: String,
    rect: [f64; 4],
    viewport: [f64; 2],
) -> Result<String, String> {
    if webview.label() != "main" || !crate::design_canvas::has_canvas(&token) {
        return Err("The preview is no longer active.".into());
    }
    let [x, y, w, h] = rect;
    if !rect
        .iter()
        .chain(&viewport)
        .all(|n| n.is_finite() && *n >= 0.0)
        || w < 1.0
        || h < 1.0
        || x + w > viewport[0]
        || y + h > viewport[1]
    {
        return Err("Preview is outside the visible window.".into());
    }
    let _permit = CAPTURE
        .try_acquire()
        .map_err(|_| "Preview capture already in progress.")?;
    #[cfg(any(target_os = "macos", windows, target_os = "linux"))]
    let result = capture(webview, rect, viewport).await;
    #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
    let result = Err("Pixel capture unavailable.".into());
    if !crate::design_canvas::has_canvas(&token) {
        return Err("The preview is no longer active.".into());
    }
    result
}

#[cfg(any(windows, target_os = "linux"))]
async fn capture(
    webview: tauri::Webview,
    rect: [f64; 4],
    viewport: [f64; 2],
) -> Result<String, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    webview
        .with_webview(move |platform| {
            #[cfg(windows)]
            let _ = portable::start(platform.controller(), tx);
            #[cfg(target_os = "linux")]
            portable::start(platform.inner(), tx, rect, viewport);
        })
        .map_err(|e| e.to_string())?;
    tokio::time::timeout(std::time::Duration::from_secs(5), async move {
        let frame = rx.await.map_err(|_| "Preview capture interrupted.")??;
        crate::blocking::run(move || portable::encode(frame, rect, viewport)).await
    })
    .await
    .map_err(|_| "Preview capture timed out.")?
}

#[cfg(target_os = "macos")]
async fn capture(
    webview: tauri::Webview,
    rect: [f64; 4],
    viewport: [f64; 2],
) -> Result<String, String> {
    use base64::Engine;
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError, NSNumber, NSPoint, NSRect, NSSize};
    use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    webview
        .with_webview(move |platform| {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            // Tauri supplies a WKWebView on the main thread. WebKit copies the
            // completion block; no view or image references cross threads.
            let view = unsafe { &*platform.inner().cast::<WKWebView>() };
            let size = view.bounds().size;
            let [x, y, w, h] = rect;
            let scale = size.width / viewport[0];
            // WebKit reports snapshot coordinates in page points. The macOS
            // title bar can reduce the CSS viewport without shifting that origin.
            let gap = size.height - viewport[1] * scale;
            if !scale.is_finite()
                || (gap.abs() > 1.0 && (gap - view.safeAreaInsets().top).abs() > 1.0)
            {
                let _ = tx.send(Err("Window dimensions changed during capture.".into()));
                return;
            }
            let config = unsafe { WKSnapshotConfiguration::new(mtm) };
            let width = (w * scale).min(720.).min(820. * w / h);
            if width < 1. {
                return;
            }
            let tx = std::cell::RefCell::new(Some(tx));
            let done = block2::RcBlock::new(move |image: *mut NSImage, _: *mut NSError| {
                let Some(tx) = tx.borrow_mut().take() else {
                    return;
                };
                let result = (|| {
                    let tiff = unsafe { image.as_ref() }?.TIFFRepresentation()?;
                    let bitmap = NSBitmapImageRep::imageRepWithData(&tiff)?;
                    let jpeg = unsafe {
                        bitmap.representationUsingType_properties(
                            NSBitmapImageFileType::JPEG,
                            &NSDictionary::new(),
                        )
                    }?;
                    if jpeg.length() > 1_500_000 {
                        return None;
                    }
                    Some(base64::engine::general_purpose::STANDARD.encode(jpeg.to_vec()))
                })();
                let _ = tx.send(result.ok_or_else(|| "No usable preview image.".into()));
            });
            unsafe {
                config.setRect(NSRect::new(
                    NSPoint::new(x * scale, y * scale),
                    NSSize::new(w * scale, h * scale),
                ));
                config.setSnapshotWidth(Some(&NSNumber::new_f64(width)));
                config.setAfterScreenUpdates(true);
                view.takeSnapshotWithConfiguration_completionHandler(Some(&config), &done);
            }
        })
        .map_err(|e| e.to_string())?;
    tokio::time::timeout(std::time::Duration::from_secs(5), rx)
        .await
        .map_err(|_| "Preview capture timed out.")?
        .map_err(|_| "Preview closed during capture.")?
}
