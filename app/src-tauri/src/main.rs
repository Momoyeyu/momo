#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod guide;
mod locale;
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
    quitting: AtomicBool,
    stopped: AtomicBool,
}

impl Desktop {
    fn runtime(&self) -> Runtime {
        self.runtime.read().unwrap().clone()
    }
}

fn trusted(url: &tauri::Url, path: &str) -> bool {
    let origin = matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    );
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
    let data = match std::env::var_os("MOMO_DESKTOP_DATA_DIR") {
        Some(directory) => std::path::absolute(directory)?,
        None => app
            .path()
            .config_dir()?
            .join(if dev { "momo-development" } else { "momo" }),
    };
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
    Ok(Resources::new(root, data.join("data"))?)
}

fn supervise(app: AppHandle, resources: Resources, mut runtime: Runtime) {
    tauri::async_runtime::spawn(async move {
        loop {
            let mut status = runtime.status();
            let started = runtime.ready().await.is_ok();
            if started {
                let mut lang = runtime.language();
                loop {
                    locale::update_tray(&app, &lang.borrow_and_update());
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
            let text = locale::current(&app);
            if started {
                app.dialog()
                    .message(text.reconnect)
                    .title(text.stopped)
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
                quit(&app);
                break;
            }
            let retry = app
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
    #[cfg(feature = "native-e2e")]
    let builder = {
        assert!(
            std::env::var_os("MOMO_DESKTOP_DATA_DIR").is_some(),
            "Native tests require an isolated data directory"
        );
        builder.plugin(tauri_plugin_wdio_webdriver::init())
    };
    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            connect,
            submit,
            window::control,
            guide::guide_control
        ])
        .setup(|app| {
            let resources = paths(app.handle())?;
            let runtime =
                tauri::async_runtime::block_on(async { Runtime::launch(resources.clone()) });
            app.manage(Desktop {
                runtime: RwLock::new(runtime.clone()),
                quitting: false.into(),
                stopped: false.into(),
            });
            app.manage(window::Controller::default());
            window::create(app.handle(), &resources.data)?;
            locale::install_tray(app.handle())?;
            supervise(app.handle().clone(), resources, runtime);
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
            if !app.state::<Desktop>().stopped.load(Ordering::Acquire) =>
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
