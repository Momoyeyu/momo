#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backup;
#[cfg(all(target_os = "macos", not(feature = "native-e2e")))]
mod escape;
mod guide;
mod locale;
#[cfg(target_os = "macos")]
mod stage_frame;
mod window;

use momo_runtime::{Connection, Resources, Runtime, Status};
use momo_sdk::{CHUNK_SIZE, Frame, PREFIX_LEN};
use std::{
    path::PathBuf,
    sync::{
        RwLock,
        atomic::{AtomicBool, Ordering},
    },
};
use tauri::{
    AppHandle, Manager, RunEvent, State, WebviewWindow, WindowEvent,
    ipc::{Channel, InvokeBody, Request, Response},
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

struct Desktop {
    runtime: RwLock<Runtime>,
    locale: locale::Locale,
    quitting: AtomicBool,
    stopped: AtomicBool,
}

impl Desktop {
    fn runtime(&self) -> Runtime {
        self.runtime.read().unwrap().clone()
    }
}

fn trusted(url: &tauri::Url, path: &str) -> bool {
    let origin = if cfg!(windows) {
        url.scheme() == "https" && url.host_str() == Some("tauri.localhost")
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    };
    origin
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && (url.path() == path || (path == "/index.html" && url.path() == "/"))
}

fn main_frame(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" && window.url().is_ok_and(|url| trusted(&url, "/index.html")) {
        Ok(())
    } else {
        Err("Untrusted desktop document".into())
    }
}

#[tauri::command]
async fn connect(
    window: WebviewWindow,
    replies: Channel<Response>,
    desktop: State<'_, Desktop>,
) -> Result<Connection, String> {
    main_frame(&window)?;
    let runtime = desktop.runtime();
    runtime.ready().await.map_err(|e| e.to_string())?;
    main_frame(&window)?;
    runtime
        .connect(move |frame| {
            frame
                .encode()
                .is_ok_and(|encoded| replies.send(Response::new(encoded)).is_ok())
        })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn submit(
    window: WebviewWindow,
    request: Request<'_>,
    desktop: State<'_, Desktop>,
) -> Result<(), String> {
    main_frame(&window)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary frame".into());
    };
    if bytes.len() > CHUNK_SIZE * 2 + PREFIX_LEN {
        return Err("Frame too large".into());
    }
    let mut frame = Frame::decode(bytes).map_err(|e| e.to_string())?;
    let token = frame
        .header
        .as_object_mut()
        .and_then(|header| header.remove("document"))
        .and_then(|id| id.as_str().filter(|s| s.len() == 64).map(String::from))
        .ok_or("Missing document identity")?;
    desktop
        .runtime()
        .submit(token, frame)
        .await
        .map_err(|e| e.to_string())
}

fn paths(app: &AppHandle) -> Result<Resources, Box<dyn std::error::Error>> {
    let dev = cfg!(debug_assertions);
    let root = if dev {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources")
    } else {
        #[cfg(target_os = "macos")]
        let root = app.path().resource_dir()?;
        #[cfg(not(target_os = "macos"))]
        let root = std::env::current_exe()?
            .parent()
            .ok_or("No executable directory")?
            .join("resources");
        root
    };
    let data = match std::env::var_os("MOMO_DESKTOP_DATA_DIR") {
        Some(directory) => std::path::absolute(directory)?.join("data"),
        None if dev => app.path().config_dir()?.join("momo-development/data"),
        None => {
            momo_runtime::prepare_player_data(&app.path().config_dir()?, &app.path().data_dir()?)?
        }
    };
    Ok(Resources::new(root, data)?)
}

fn supervise(app: AppHandle, resources: Resources, mut runtime: Runtime, tray: locale::TrayLabels) {
    tauri::async_runtime::spawn(async move {
        loop {
            let mut status = runtime.status();
            let started = runtime.ready().await.is_ok();
            if started {
                #[cfg(all(target_os = "macos", not(feature = "native-e2e")))]
                escape::watch(runtime.clone());
                let mut lang = runtime.language();
                loop {
                    let labels = app
                        .state::<Desktop>()
                        .locale
                        .resolve(&lang.borrow_and_update());
                    if let Err(error) = tray.update(labels) {
                        eprintln!("Could not update tray labels: {error}");
                    }
                    tokio::select! {
                        _=status.wait_for(|s|matches!(s,Status::Failed(_)|Status::Stopped))=>break,
                        result=lang.changed()=>{if result.is_err(){break;}}
                    }
                }
            }
            let desktop = app.state::<Desktop>();
            if desktop.quitting.load(Ordering::Acquire) {
                break;
            }
            // A clean stop outside application quit follows a WebKit content
            // process loss. Replace the service only after its children exit.
            let recovering = *status.borrow() == Status::Stopped;
            let text = locale::current(&app);
            if started && !recovering {
                app.dialog()
                    .message(text.reconnect)
                    .title(text.stopped)
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
                quit(&app);
                break;
            }
            let retry = recovering
                || app
                    .dialog()
                    .message(text.help)
                    .title(text.failed)
                    .kind(MessageDialogKind::Error)
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        text.retry.into(),
                        text.quit.into(),
                    ))
                    .blocking_show();
            if !retry || desktop.quitting.load(Ordering::Acquire) {
                quit(&app);
                break;
            }
            runtime = Runtime::launch(resources.clone());
            *desktop.runtime.write().unwrap() = runtime.clone();
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.reload();
            }
        }
    });
}

fn quit(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    if desktop.quitting.swap(true, Ordering::AcqRel) {
        return;
    }
    let runtime = desktop.runtime();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = runtime.shutdown().await;
        handle
            .state::<Desktop>()
            .stopped
            .store(true, Ordering::Release);
        handle.exit(if result.is_ok() { 0 } else { 1 });
    });
}

fn main() {
    let builder =
        tauri::Builder::default().plugin(tauri_plugin_single_instance::init(|app, _, _| {
            window::recover(app)
        }));
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        let app = webview.app_handle();
        if webview.label() != "main" {
            if let Some(guide) = app.get_webview_window("permission-guide") {
                let _ = guide.destroy();
            }
            return;
        }
        let desktop = app.state::<Desktop>();
        if !desktop.quitting.load(Ordering::Acquire) {
            let runtime = desktop.runtime();
            window::recover(app);
            tauri::async_runtime::spawn(async move {
                let _ = runtime.shutdown().await;
            });
        }
    });
    #[cfg(feature = "native-e2e")]
    let builder = {
        assert!(
            std::env::var_os("MOMO_DESKTOP_DATA_DIR").is_some(),
            "Native tests require an isolated data directory"
        );
        builder.plugin(tauri_plugin_wdio_webdriver::init())
    };
    let app = builder
        .on_permission_request(|webview, kind| {
            use tauri::webview::{PermissionKind, PermissionResponse};
            // The embedded WebDriver build uses synthetic tracks only.
            if cfg!(feature = "native-e2e")
                && matches!(
                    kind,
                    PermissionKind::Microphone | PermissionKind::DisplayCapture
                )
            {
                return PermissionResponse::Deny;
            }
            if webview.label() == "main"
                && webview.url().is_ok_and(|url| trusted(&url, "/index.html"))
                && matches!(
                    kind,
                    PermissionKind::Microphone
                        | PermissionKind::DisplayCapture
                        | PermissionKind::Autoplay
                )
            {
                PermissionResponse::Default
            } else {
                PermissionResponse::Deny
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            connect,
            submit,
            backup::begin_export,
            backup::export_chunk,
            window::control,
            guide::guide_control,
            #[cfg(target_os = "macos")]
            stage_frame::stage_frame
        ])
        .setup(|app| {
            let language = locale::Locale::new(&sys_locale::get_locale().unwrap_or_default());
            let resources = match paths(app.handle()) {
                Ok(resources) => resources,
                Err(error) => {
                    // Don't silently create a blank save when a previous profile
                    // is unreadable. A setup callback runs on the UI thread.
                    eprintln!("momo could not prepare its resources or profile: {error}");
                    let text = language.resolve("");
                    let handle = app.handle().clone();
                    app.dialog()
                        .message(text.help)
                        .title(text.failed)
                        .kind(MessageDialogKind::Error)
                        .show(move |_| handle.exit(1));
                    return Ok(());
                }
            };
            let runtime =
                tauri::async_runtime::block_on(async { Runtime::launch(resources.clone()) });
            app.manage(Desktop {
                runtime: RwLock::new(runtime.clone()),
                locale: language,
                quitting: false.into(),
                stopped: false.into(),
            });
            app.manage(window::Controller::default());
            app.manage(backup::Exports::default());
            window::create(app.handle(), &resources.data)?;
            let tray = locale::install_tray(app.handle())?;
            supervise(app.handle().clone(), resources, runtime, tray);
            Ok(())
        })
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(e) => {
            eprintln!("momo could not initialize: {e}");
            std::process::exit(1);
        }
    };
    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, .. }
            if app
                .try_state::<Desktop>()
                .is_some_and(|d| !d.stopped.load(Ordering::Acquire)) =>
        {
            api.prevent_exit();
            quit(app);
        }
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } if label == "main" => {
            api.prevent_close();
            quit(app);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => window::recover(app),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::trusted;
    use tauri::Url;

    #[test]
    fn only_the_platform_origin_and_the_requested_document_are_trusted() {
        let (origin, other) = if cfg!(windows) {
            ("https://tauri.localhost", "tauri://localhost")
        } else {
            ("tauri://localhost", "https://tauri.localhost")
        };
        let check = |page: &str, path| trusted(&Url::parse(page).unwrap(), path);
        assert!(check(&format!("{origin}/#/chat"), "/index.html"));
        assert!(check(
            &format!("{origin}/index.html#/settings"),
            "/index.html"
        ));
        let guide = format!("{origin}/permission-guide.html");
        assert!(check(&guide, "/permission-guide.html"));
        assert!(!check(&guide, "/index.html"));
        assert!(!check(&format!("{origin}/"), "/permission-guide.html"));
        for candidate in [
            format!("{other}/"),
            format!("{origin}:5174/"),
            format!("{origin}.example.com/"),
            format!("{origin}/assets/index.html"),
            format!("{}/", origin.replace("://", "://guest@")),
            "http://tauri.localhost/".into(),
            "file:///index.html".into(),
            "https://localhost/".into(),
        ] {
            assert!(!check(&candidate, "/index.html"), "{candidate}");
        }
    }
}
