use serde::{Deserialize, Serialize};
#[cfg(target_os = "macos")]
use tauri::{Emitter, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri::{Manager, WebviewWindow};
#[cfg(target_os = "macos")]
use tauri_plugin_opener::OpenerExt;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Screen,
    Input,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Copy {
    title: String,
    instructions: String,
    drag_label: String,
    done_label: String,
    granted_label: String,
    close_label: String,
    open_settings_label: Option<String>,
    reveal_label: Option<String>,
}

#[cfg(target_os = "macos")]
fn bundle() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    let app = exe.ancestors().nth(3)?;
    (exe.ends_with("Contents/MacOS/momo")
        && app.extension()? == "app"
        && app.join("Contents/Info.plist").is_file())
    .then(|| app.to_owned())
}

#[cfg(target_os = "macos")]
pub fn request(window: &WebviewWindow, kind: Kind) -> Result<(), String> {
    let url = match kind {
        Kind::Screen => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        }
        Kind::Input => {
            window
                .run_on_main_thread(|| {
                    unsafe extern "C" {
                        fn momoRequestAccessibility();
                    }
                    // SAFETY: the system prompt is requested on the AppKit thread.
                    unsafe {
                        momoRequestAccessibility();
                    }
                })
                .map_err(|e| e.to_string())?;
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        }
    };
    window
        .opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "macos"))]
pub fn request(_: &WebviewWindow, _: Kind) -> Result<(), String> {
    Err("System permission setup is unavailable".into())
}

pub fn close(window: &WebviewWindow) {
    if let Some(guide) = window.get_webview_window("permission-guide") {
        let _ = guide.destroy();
    }
}

#[cfg(any(test, target_os = "macos"))]
fn placement([x, y, w, h]: [f64; 4], [ax, ay, aw, ah]: [f64; 4]) -> (f64, f64, f64, &'static str) {
    let gap = 8.;
    let height = 132.;
    let right = x + w;
    let bottom = y + h;
    let edge = x + (w * 0.29).round().min(220.);
    let preferred = (right - edge).max(520.).min(aw);
    let compact = preferred.min(340.);
    let centered = edge + (right - edge - preferred) / 2.;
    let (left, top, width, arrow) = if bottom + gap + height <= ay + ah {
        (centered, bottom + gap, preferred, "up")
    } else if ax + aw - right - gap >= compact {
        (
            right + gap,
            bottom - height,
            preferred.min(ax + aw - right - gap),
            "left",
        )
    } else if x - gap - ax >= compact {
        let width = preferred.min(x - gap - ax);
        (x - gap - width, bottom - height, width, "right")
    } else if y - gap - height >= ay {
        (centered, y - gap - height, preferred, "down")
    } else {
        (x + gap, bottom - height - gap, compact, "right")
    };
    (
        left.clamp(ax, ax + aw - width).round(),
        top.clamp(ay, (ay + ah - height).max(ay)).round(),
        width,
        arrow,
    )
}

#[cfg(target_os = "macos")]
async fn settings_frame(app: &std::path::Path) -> Option<[f64; 4]> {
    use std::time::Duration;
    let helper = app.join("Contents/Resources/helpers/momo-permission-settings-frame");
    for _ in 0..18 {
        let output = tokio::process::Command::new(&helper)
            .kill_on_drop(true)
            .output();
        if let Ok(Ok(result)) = tokio::time::timeout(Duration::from_millis(550), output).await
            && result.status.success()
            && result.stdout.len() <= 256
            && let Ok(frame) = serde_json::from_slice::<[f64; 4]>(&result.stdout)
            && frame[2] > 0.
            && frame[3] > 0.
        {
            return Some(frame);
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
    None
}

#[cfg(target_os = "macos")]
pub async fn open(window: &WebviewWindow, kind: Kind, copy: Copy) -> Result<(), String> {
    for (text, limit) in [
        (&copy.title, 100),
        (&copy.instructions, 500),
        (&copy.drag_label, 200),
        (&copy.done_label, 100),
        (&copy.granted_label, 200),
        (&copy.close_label, 100),
    ] {
        if text.trim().is_empty() || text.encode_utf16().count() > limit {
            return Err("Invalid guide copy".into());
        }
    }
    if [&copy.open_settings_label, &copy.reveal_label]
        .into_iter()
        .flatten()
        .any(|s| s.trim().is_empty() || s.encode_utf16().count() > 100)
    {
        return Err("Invalid guide label".into());
    }
    close(window);
    let app = bundle();
    request(window, kind)?;
    let frame = if let Some(app) = &app {
        Some(
            settings_frame(app)
                .await
                .ok_or("System settings unavailable")?,
        )
    } else {
        None
    };
    crate::main_frame(window)?;
    let monitor = if let Some([x, y, w, h]) = frame {
        let scale = window.scale_factor().map_err(|e| e.to_string())?;
        window.monitor_from_point((x + w / 2.) * scale, (y + h / 2.) * scale)
    } else {
        window.current_monitor()
    }
    .map_err(|e| e.to_string())?
    .ok_or("Missing display")?;
    let scale = monitor.scale_factor();
    let work = monitor.work_area();
    let p = work.position.to_logical::<f64>(scale);
    let s = work.size.to_logical::<f64>(scale);
    let (x, y, width, arrow) = frame
        .map(|rect| placement(rect, [p.x, p.y, s.width, s.height]))
        .unwrap_or((p.x + s.width - 544., p.y + s.height - 156., 520., "up"));
    let initial = serde_json::json!({"copy":copy,"arrow":arrow,"canDrag":app.is_some()});
    let guide = WebviewWindowBuilder::new(
        window.app_handle(),
        "permission-guide",
        WebviewUrl::App("permission-guide.html".into()),
    )
    .title(&copy.title)
    .position(x, y)
    .inner_size(width, 132.)
    .decorations(false)
    .transparent(true)
    .focused(false)
    .always_on_top(true)
    .resizable(false)
    .minimizable(false)
    .maximizable(false)
    .accept_first_mouse(true)
    .skip_taskbar(true)
    .visible_on_all_workspaces(true)
    .on_navigation(|url| crate::trusted(url, "/permission-guide.html"))
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .initialization_script(format!("window.momoGuide={initial};"))
    .build()
    .map_err(|e| e.to_string())?;
    let owner = window.clone();
    guide.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = owner.emit("momo-permission-closed", ());
            let _ = owner.show();
            let _ = owner.set_focus();
        }
    });
    window.hide().map_err(|e| e.to_string())
}

#[cfg(not(target_os = "macos"))]
pub async fn open(window: &WebviewWindow, kind: Kind, _: Copy) -> Result<(), String> {
    request(window, kind)
}

#[tauri::command]
pub fn guide_control(window: WebviewWindow, action: String) -> Result<(), String> {
    if window.label() != "permission-guide"
        || !window
            .url()
            .is_ok_and(|url| crate::trusted(&url, "/permission-guide.html"))
    {
        return Err("Invalid permission guide".into());
    }
    match action.as_str() {
        "dismiss" => window.destroy().map_err(|e| e.to_string()),
        #[cfg(target_os = "macos")]
        "reveal" => window
            .opener()
            .reveal_item_in_dir(bundle().ok_or("No application bundle")?)
            .map_err(|e| e.to_string()),
        #[cfg(target_os = "macos")]
        "drag" if bundle().is_some() => {
            let view = window.clone();
            window
                .run_on_main_thread(move || {
                    unsafe extern "C" {
                        fn momoDragApplication(handle: *mut std::ffi::c_void);
                    }
                    if let Ok(handle) = view.ns_window() {
                        // SAFETY: NSWindow lives for this call on the main thread.
                        unsafe {
                            momoDragApplication(handle);
                        }
                    }
                })
                .map_err(|e| e.to_string())
        }
        _ => Err("Unknown guide action".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn guide_keeps_switches_visible_and_respects_secondary_displays() {
        assert_eq!(
            placement([50., 30., 700., 500.], [0., 0., 1280., 800.]).3,
            "up"
        );
        assert_eq!(
            placement([-790., 30., 750., 720.], [-1440., 20., 1440., 780.]).3,
            "right"
        );
        assert_eq!(
            placement([10., 0., 600., 720.], [0., 0., 1050., 780.]).3,
            "left"
        );
    }
}
