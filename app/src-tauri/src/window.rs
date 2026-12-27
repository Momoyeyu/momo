use crate::{Desktop, guide, locale, main_frame, quit, trusted};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
    utils::config::{BackgroundThrottlingPolicy, Color},
    webview::{NewWindowResponse, PageLoadEvent},
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_opener::OpenerExt;

type WindowResult<T> = Result<T, String>;
fn failure(e: tauri::Error) -> String {
    e.to_string()
}

#[derive(Default)]
pub struct Controller(Mutex<Modes>);

#[derive(Default, Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Chat,
    Pet,
}

#[derive(Serialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
struct Panel {
    width: f64,
    pet_width: f64,
}

#[derive(Default, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct State {
    mode: Mode,
    click_through: bool,
    fullscreen: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    panel: Option<Panel>,
}

#[derive(Deserialize, Clone, Copy)]
pub struct Point {
    x: f64,
    y: f64,
}
#[derive(Deserialize, Clone, Copy)]
pub struct Region {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Region {
    fn valid(self) -> bool {
        [self.x, self.y, self.width, self.height]
            .into_iter()
            .all(|n| (0.0..=1.0).contains(&n))
            && self.x + self.width <= 1.001
            && self.y + self.height <= 1.001
    }
    fn contains(self, x: f64, y: f64) -> bool {
        (self.x..=self.x + self.width).contains(&x) && (self.y..=self.y + self.height).contains(&y)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Start,
    Move,
    End,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    Quit,
    HandBack {
        visit: momo_runtime::DesktopVisit,
    },
    ChooseMinecraftInstance,
    RequestSystemPermission {
        kind: guide::Kind,
    },
    OpenPermissionGuide {
        kind: guide::Kind,
        copy: guide::Copy,
    },
    ClosePermissionGuide,
    PermissionGuideGranted {
        granted: bool,
    },
    State,
    Mode {
        mode: Mode,
    },
    Panel {
        open: bool,
    },
    ClickThrough {
        enabled: bool,
    },
    Overlay {
        enabled: bool,
    },
    Regions {
        regions: Vec<Region>,
    },
    Drag {
        phase: Phase,
        point: Option<Point>,
    },
    FinishTitleDrag {
        dx: f64,
        dy: f64,
    },
    ToggleFullscreen,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

impl Bounds {
    fn current(window: &WebviewWindow) -> WindowResult<Self> {
        let p = window.outer_position().map_err(failure)?;
        let s = window.inner_size().map_err(failure)?;
        Ok(Self {
            x: p.x,
            y: p.y,
            width: s.width,
            height: s.height,
        })
    }
    fn area(window: &WebviewWindow) -> WindowResult<Self> {
        let screen = window
            .current_monitor()
            .map_err(failure)?
            .ok_or("No display")?;
        let work = screen.work_area();
        Ok(Self {
            x: work.position.x,
            y: work.position.y,
            width: work.size.width,
            height: work.size.height,
        })
    }
    fn fit(mut self, area: Self) -> Self {
        self.width = self.width.min(area.width);
        self.height = self.height.min(area.height);
        self.x = self
            .x
            .clamp(area.x, area.x + (area.width - self.width) as i32);
        self.y = self
            .y
            .clamp(area.y, area.y + (area.height - self.height) as i32);
        self
    }
    fn translated(mut self, dx: f64, dy: f64, scale: f64) -> Self {
        self.x = self.x.saturating_add((dx * scale).round() as i32);
        self.y = self.y.saturating_add((dy * scale).round() as i32);
        self
    }

    fn apply(self, window: &WebviewWindow) -> WindowResult<()> {
        window
            .set_size(PhysicalSize::new(self.width, self.height))
            .map_err(failure)?;
        window
            .set_position(PhysicalPosition::new(self.x, self.y))
            .map_err(failure)
    }
}

#[derive(Default)]
struct Modes {
    state: State,
    chat: Option<Bounds>,
    before_fullscreen: Option<Bounds>,
    drag: Option<(Point, Bounds)>,
    regions: Vec<Region>,
    refreshed: Option<Instant>,
    ignored: bool,
    tracker: u64,
}

fn native_mode(window: &WebviewWindow, pet: bool, overlay: bool) -> WindowResult<()> {
    #[cfg(target_os = "macos")]
    {
        unsafe extern "C" {
            fn momoWindowMode(handle: *mut std::ffi::c_void, pet: bool, overlay: bool);
        }
        // SAFETY: window actions are dispatched on the AppKit main thread.
        unsafe {
            momoWindowMode(window.ns_window().map_err(failure)?, pet, overlay);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (window, pet, overlay);
    Ok(())
}

impl Modes {
    fn publish(&self, window: &WebviewWindow) -> WindowResult<()> {
        window
            .emit("momo-window-state", &self.state)
            .map_err(failure)
    }
    fn ignore(&mut self, window: &WebviewWindow, ignore: bool) -> WindowResult<()> {
        if self.ignored != ignore {
            window.set_ignore_cursor_events(ignore).map_err(failure)?;
            self.ignored = ignore;
        }
        Ok(())
    }
    fn refresh(&mut self, window: &WebviewWindow) -> WindowResult<()> {
        if !self.state.click_through
            || self.regions.is_empty()
            || !self
                .refreshed
                .is_some_and(|t| t.elapsed() <= Duration::from_secs(1))
        {
            return self.ignore(window, false);
        }
        let Ok(point) = window.cursor_position() else {
            return self.ignore(window, false);
        };
        let bounds = Bounds::current(window)?;
        let x = (point.x - bounds.x as f64) / f64::from(bounds.width.max(1));
        let y = (point.y - bounds.y as f64) / f64::from(bounds.height.max(1));
        self.ignore(window, !self.regions.iter().any(|r| r.contains(x, y)))
    }

    fn click_through(&mut self, window: &WebviewWindow, enabled: bool) -> WindowResult<()> {
        if enabled && self.state.mode != Mode::Pet {
            return Err("Not in pet mode".into());
        }
        self.tracker += 1;
        self.drag = None;
        self.state.click_through = enabled;
        self.refresh(window)?;
        if enabled {
            let generation = self.tracker;
            let app = window.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_millis(16)).await;
                    let Some(window) = app.get_webview_window("main") else {
                        break;
                    };
                    let (answer, received) = tokio::sync::oneshot::channel();
                    let dispatch = window.clone();
                    if dispatch
                        .run_on_main_thread(move || {
                            let controller = window.state::<Controller>();
                            let mut modes = controller.0.lock().unwrap();
                            if modes.tracker != generation {
                                return;
                            }
                            let _ = modes.refresh(&window);
                            let _ = answer.send(());
                        })
                        .is_err()
                        || received.await.is_err()
                    {
                        break;
                    }
                }
            });
        }
        self.publish(window)
    }

    fn set_mode(&mut self, window: &WebviewWindow, mode: Mode) -> WindowResult<()> {
        if self.state.mode == mode {
            return Ok(());
        }
        let pet = mode == Mode::Pet;
        if pet
            && (window.is_fullscreen().map_err(failure)?
                || window.is_maximized().map_err(failure)?)
        {
            return Err("Exit fullscreen before switching to desktop pet".into());
        }
        let scale = window.scale_factor().map_err(failure)?;
        let area = Bounds::area(window)?;
        let old = Bounds::current(window)?;
        let px = |n: f64| (n * scale).round() as u32;
        let target = if pet {
            self.chat = Some(old);
            let width = px(360.).min(area.width);
            let height = px(520.).min(area.height);
            Bounds {
                x: area.x + (area.width - width).saturating_sub(px(16.)) as i32,
                y: area.y + (area.height - height).saturating_sub(px(16.)) as i32,
                width,
                height,
            }
        } else {
            self.chat.unwrap_or(old).fit(area)
        };
        self.tracker += 1;
        self.drag = None;
        self.regions.clear();
        self.ignore(window, false)?;
        let min = if pet { (320., 440.) } else { (960., 540.) };
        window
            .set_min_size(Some(PhysicalSize::new(
                px(min.0).min(area.width),
                px(min.1).min(area.height),
            )))
            .map_err(failure)?;
        window.set_resizable(!pet).map_err(failure)?;
        window.set_always_on_top(pet).map_err(failure)?;
        #[cfg(target_os = "macos")]
        window.set_visible_on_all_workspaces(pet).map_err(failure)?;
        #[cfg(not(target_os = "macos"))]
        window.set_decorations(!pet).map_err(failure)?;
        #[cfg(not(target_os = "linux"))]
        window.set_shadow(!pet).map_err(failure)?;
        native_mode(window, pet, false)?;
        window
            .set_background_color(Some(if pet {
                Color(0, 0, 0, 0)
            } else {
                Color(24, 21, 31, 255)
            }))
            .map_err(failure)?;
        target.apply(window)?;
        self.state = State {
            mode,
            ..State::default()
        };
        self.publish(window)
    }

    fn panel(&mut self, window: &WebviewWindow, open: bool) -> WindowResult<()> {
        if self.state.mode != Mode::Pet || open == self.state.panel.is_some() {
            return Ok(());
        }
        let scale = window.scale_factor().map_err(failure)?;
        let mut bounds = Bounds::current(window)?;
        let area = Bounds::area(window)?;
        let original = self
            .state
            .panel
            .map_or(bounds.width, |p| (p.pet_width * scale).round() as u32);
        let width = if open {
            area.width
                .saturating_sub(original)
                .min((292. * scale).round() as u32)
        } else {
            0
        };
        bounds.x += bounds.width as i32 - original as i32 - width as i32;
        bounds.width = original + width;
        bounds.fit(area).apply(window)?;
        self.state.panel = open.then_some(Panel {
            width: width as f64 / scale,
            pet_width: original as f64 / scale,
        });
        self.drag = None;
        self.regions.clear();
        self.refresh(window)?;
        self.publish(window)
    }

    fn drag(
        &mut self,
        window: &WebviewWindow,
        phase: Phase,
        point: Option<Point>,
    ) -> WindowResult<()> {
        if matches!(phase, Phase::End) {
            self.drag = None;
            return Ok(());
        }
        if self.state.mode != Mode::Pet || self.state.click_through {
            return Ok(());
        }
        let scale = window.scale_factor().map_err(failure)?;
        let current = match point {
            Some(point) if point.x.is_finite() && point.y.is_finite() => point,
            Some(_) => return Err("Invalid pointer".into()),
            None => {
                let pos = window.cursor_position().map_err(failure)?;
                Point {
                    x: pos.x / scale,
                    y: pos.y / scale,
                }
            }
        };
        if matches!(phase, Phase::Start) {
            self.drag = Some((current, Bounds::current(window)?));
        } else if let Some((start, bounds)) = self.drag {
            let target = bounds
                .translated(current.x - start.x, current.y - start.y, scale)
                .fit(Bounds::area(window)?);
            window
                .set_position(PhysicalPosition::new(target.x, target.y))
                .map_err(failure)?;
        }
        Ok(())
    }

    fn toggle(&mut self, window: &WebviewWindow) -> WindowResult<()> {
        if self.state.mode == Mode::Pet {
            return Ok(());
        }
        let enter = !window.is_fullscreen().map_err(failure)?;
        if enter && !window.is_maximized().map_err(failure)? {
            self.before_fullscreen = Some(Bounds::current(window)?);
        }
        window.set_fullscreen(enter).map_err(failure)?;
        #[cfg(target_os = "windows")]
        if !enter && let Some(saved) = self.before_fullscreen.take() {
            saved.fit(Bounds::area(window)?).apply(window)?;
        }
        self.state.fullscreen = enter;
        self.publish(window)
    }

    fn apply(&mut self, window: &WebviewWindow, action: Action) -> WindowResult<Value> {
        match action {
            Action::Mode { mode } => self.set_mode(window, mode)?,
            Action::Panel { open } => self.panel(window, open)?,
            Action::ClickThrough { enabled } => self.click_through(window, enabled)?,
            Action::Overlay { enabled } => {
                if self.state.mode == Mode::Pet {
                    native_mode(window, true, enabled)?;
                }
            }
            Action::State => self.state.fullscreen = window.is_fullscreen().map_err(failure)?,
            Action::FinishTitleDrag { dx, dy } => {
                if !dx.is_finite() || !dy.is_finite() {
                    return Err("Invalid title bar drag".into());
                }
                if self.state.mode == Mode::Chat
                    && !window.is_fullscreen().map_err(failure)?
                    && !window.is_maximized().map_err(failure)?
                {
                    let target = Bounds::current(window)?
                        .translated(dx, dy, window.scale_factor().map_err(failure)?)
                        .fit(Bounds::area(window)?);
                    window
                        .set_position(PhysicalPosition::new(target.x, target.y))
                        .map_err(failure)?;
                }
            }
            Action::ToggleFullscreen => self.toggle(window)?,
            Action::Regions { regions } => {
                if regions.len() > 64 || !regions.iter().all(|r| r.valid()) {
                    return Err("Invalid hit regions".into());
                }
                self.regions = regions;
                self.refreshed = Some(Instant::now());
                self.refresh(window)?;
            }
            Action::Drag { phase, point } => self.drag(window, phase, point)?,
            _ => return Err("Not a window action".into()),
        }
        Ok(json!(self.state))
    }
}

#[tauri::command]
pub async fn control(window: WebviewWindow, request: Action) -> WindowResult<Value> {
    main_frame(&window)?;
    match request {
        Action::Quit => quit(window.app_handle()),
        Action::HandBack { visit } => window.state::<Desktop>().runtime().hand_back(visit),
        Action::ChooseMinecraftInstance => {
            let path = window
                .dialog()
                .file()
                .set_parent(&window)
                .blocking_pick_folder();
            return Ok(json!(
                path.and_then(|file| file.into_path().ok())
                    .and_then(|p| p.to_str().map(str::to_owned))
            ));
        }
        Action::OpenPermissionGuide { kind, copy } => guide::open(&window, kind, copy).await?,
        Action::RequestSystemPermission { kind } => guide::request(&window, kind)?,
        Action::ClosePermissionGuide => guide::close(&window),
        Action::PermissionGuideGranted { granted } => {
            if granted {
                guide::close(&window);
            }
        }
        action => {
            let (sender, result) = tokio::sync::oneshot::channel();
            let dispatch = window.clone();
            dispatch
                .run_on_main_thread(move || {
                    let controller = window.state::<Controller>();
                    let reply = controller.0.lock().unwrap().apply(&window, action);
                    let _ = sender.send(reply);
                })
                .map_err(failure)?;
            return result.await.map_err(|_| "Window unavailable")?;
        }
    }
    Ok(Value::Null)
}

pub fn disable_click_through(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let controller = window.state::<Controller>();
        let _ = controller.0.lock().unwrap().click_through(&window, false);
    }
}

pub fn recover(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // Cmd/Ctrl+Shift+M and the tray must also stop a granted desktop visit
        // if the WebView is busy. Ordinary chat has no such visit.
        let runtime = app.state::<Desktop>().runtime();
        let visit = runtime.desktop_visits().borrow().clone();
        if let Some(visit) = visit {
            runtime.hand_back(visit);
        }
        guide::close(&window);
        let _ = window.unminimize();
        let controller = window.state::<Controller>();
        if let Ok(mut modes) = controller.0.try_lock() {
            let _ = modes.set_mode(&window, Mode::Chat);
            let _ = modes.click_through(&window, false);
        }
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn create(app: &AppHandle, data: &std::path::Path) -> tauri::Result<()> {
    let opener = app.clone();
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("momo")
        .inner_size(1280., 800.)
        .min_inner_size(960., 540.)
        .center()
        .visible(false)
        .transparent(true)
        .background_color(Color(24, 21, 31, 255))
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .disable_drag_drop_handler()
        .on_navigation(|url| trusted(url, "/index.html"))
        .on_new_window(move |url, _| {
            if url.scheme() == "https"
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
            {
                let text = locale::current(&opener);
                let handle = opener.clone();
                opener
                    .dialog()
                    .message(url.as_str())
                    .title(url.host_str().unwrap_or_default())
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        text.open.into(),
                        text.cancel.into(),
                    ))
                    .show(move |yes| {
                        if yes {
                            let _ = handle.opener().open_url(url.as_str(), None::<&str>);
                        }
                    });
            }
            NewWindowResponse::Deny
        })
        .on_page_load(|window, load| {
            if load.event() == PageLoadEvent::Started {
                window.state::<crate::backup::Exports>().reset();
                guide::close(&window);
                let runtime = window.state::<Desktop>().runtime();
                tauri::async_runtime::spawn(async move {
                    runtime.disconnect().await;
                });
            } else {
                recover(window.app_handle());
            }
        });
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .profile_identifier(
            *uuid::Uuid::new_v5(
                &uuid::Uuid::NAMESPACE_URL,
                data.as_os_str().as_encoded_bytes(),
            )
            .as_bytes(),
        );
    #[cfg(not(target_os = "macos"))]
    let builder = builder
        .data_directory(data.with_file_name("WebView"))
        .use_https_scheme(true);
    let window = builder.build()?;
    let current = window.clone();
    window.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. }
        ) {
            let controller = current.state::<Controller>();
            if let Ok(mut modes) = controller.0.try_lock()
                && let Ok(full) = current.is_fullscreen()
                && modes.state.fullscreen != full
            {
                modes.state.fullscreen = full;
                let _ = modes.publish(&current);
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn work_area_preserves_secondary_display_origin() {
        let area = Bounds {
            x: -1536,
            y: 20,
            width: 1536,
            height: 800,
        };
        let target = Bounds {
            x: 88,
            y: 800,
            width: 640,
            height: 500,
        }
        .fit(area);
        assert_eq!(
            target,
            Bounds {
                x: -640,
                y: 320,
                width: 640,
                height: 500
            }
        );
    }
    #[test]
    fn dragging_scales_only_the_pointer_delta() {
        let window = Bounds {
            x: -1680,
            y: 137,
            width: 1280,
            height: 800,
        };
        assert_eq!(
            window.translated(50., 28.5, 2.),
            Bounds {
                x: -1580,
                y: 194,
                ..window
            }
        );
        assert_eq!(
            window.translated(-31., 12., 1.5),
            Bounds {
                x: -1727,
                y: 155,
                ..window
            }
        );
    }

    #[test]
    fn hit_rectangles_are_bounded() {
        let valid = Region {
            x: 0.2,
            y: 0.1,
            width: 0.3,
            height: 0.1,
        };
        assert!(valid.valid() && valid.contains(0.3, 0.11));
        assert!(
            !Region {
                width: 0.95,
                ..valid
            }
            .valid()
        );
        assert!(
            !Region {
                y: f64::NAN,
                ..valid
            }
            .valid()
        );
    }
}
