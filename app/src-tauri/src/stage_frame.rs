//! Capture the displayed game frame inside its own WKWebView. WKWebView can
//! report a cloned SVG as ready before painting its nested room and portrait.
use std::{ffi::c_void, time::Duration};
use tauri::{WebviewWindow, ipc::Response};
use tokio::sync::oneshot;

type Sender = oneshot::Sender<Option<Vec<u8>>>;

fn valid([x, y, w, h]: [f64; 4]) -> bool {
    [x, y, w, h].iter().all(|n| (0.0..=1.0).contains(n))
        && w > 0.0
        && h > 0.0
        && x + w <= 1.001
        && y + h <= 1.001
}

// The native completion owns one sender, even when the caller has navigated
// away. Copy the data before its autorelease pool drains.
unsafe extern "C" fn complete(context: *mut c_void, bytes: *const u8, length: usize) {
    // SAFETY: momoStageFrame calls this exactly once per Box::into_raw below.
    let sender = unsafe { Box::from_raw(context.cast::<Sender>()) };
    let png = (!bytes.is_null() && (1..=5 * 1024 * 1024).contains(&length)).then(|| {
        // SAFETY: the NSData passed by the completion is live for this call.
        unsafe { std::slice::from_raw_parts(bytes, length) }.to_vec()
    });
    let _ = sender.send(png);
}

#[tauri::command]
pub async fn stage_frame(window: WebviewWindow, rect: [f64; 4]) -> Result<Response, String> {
    unsafe extern "C" {
        fn momoStageFrame(
            view: *mut c_void,
            area: *const f64,
            context: *mut c_void,
            reply: unsafe extern "C" fn(*mut c_void, *const u8, usize),
        );
    }
    crate::main_frame(&window)?;
    if !valid(rect) {
        return Err("Invalid stage bounds".into());
    }
    let (send, receive) = oneshot::channel::<Option<Vec<u8>>>();
    window
        .with_webview(move |view| {
            // SAFETY: Tauri supplies the current WKWebView on the main thread.
            // The rect is read synchronously. Only the sender escapes this call.
            unsafe {
                momoStageFrame(
                    view.inner(),
                    rect.as_ptr(),
                    Box::into_raw(Box::new(send)).cast(),
                    complete,
                );
            }
        })
        .map_err(|e| e.to_string())?;
    let bytes = tokio::time::timeout(Duration::from_secs(1), receive)
        .await
        .ok()
        .and_then(Result::ok)
        .flatten()
        .ok_or("Stage frame unavailable")?;
    crate::main_frame(&window)?;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::valid;
    #[test]
    fn stage_stays_in_the_originating_view() {
        assert!(valid([0., 0.06, 1., 0.9]));
        assert!(valid([0., 0., 1., 1.]));
        assert!(!valid([0., 0., 0., 1.]));
        assert!(!valid([0.5, 0., 0.75, 1.]));
        assert!(!valid([0., -0.1, 1., 1.]));
        assert!(!valid([0., 0., f64::NAN, 1.]));
    }
}
