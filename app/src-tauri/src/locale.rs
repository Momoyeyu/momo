use crate::{Desktop, quit, window};
use tauri::{
    AppHandle, Manager,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{TrayIconBuilder, TrayIconEvent},
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub struct Text {
    pub cancel: &'static str,
    pub open: &'static str,
    pub stopped: &'static str,
    pub reconnect: &'static str,
    pub failed: &'static str,
    pub help: &'static str,
    pub retry: &'static str,
    pub quit: &'static str,
    back: &'static str,
    disable: &'static str,
}

fn messages(language: &str) -> Text {
    let locale = if language.is_empty() {
        sys_locale::get_locale().unwrap_or_default()
    } else {
        language.to_string()
    };
    match locale.split(['-', '_']).next() {
        Some("zh") => Text {
            cancel: "取消",
            open: "在浏览器中打开",
            stopped: "momo 的后台服务已停止",
            reconnect: "请重新启动 momo 以恢复连接。活动不会自动恢复。",
            failed: "momo 无法启动",
            help: "请检查安装文件是否完整、数据目录是否被其他程序占用。",
            retry: "重试",
            quit: "退出",
            back: "返回对话",
            disable: "关闭鼠标穿透",
        },
        Some("ja") => Text {
            cancel: "キャンセル",
            open: "ブラウザで開く",
            stopped: "momo のバックグラウンドサービスが停止しました",
            reconnect: "momo を再起動して再接続してください。進行中のアクティビティは自動では再開されません。",
            failed: "momo を起動できませんでした",
            help: "必要なファイルがすべてインストールされているか、データフォルダを別のプロセスが使用していないか確認してください。",
            retry: "再試行",
            quit: "終了",
            back: "会話に戻る",
            disable: "クリック透過を解除",
        },
        _ => Text {
            cancel: "Cancel",
            open: "Open in browser",
            stopped: "momo’s background service stopped",
            reconnect: "Restart momo to reconnect. Activities won’t resume automatically.",
            failed: "momo could not start",
            help: "Check that all required files are installed and no other process is using the data folder.",
            retry: "Retry",
            quit: "Quit",
            back: "Back to chat",
            disable: "Disable click-through",
        },
    }
}

pub fn current(app: &AppHandle) -> Text {
    messages(&app.state::<Desktop>().runtime().language().borrow())
}

fn menu(app: &AppHandle, text: Text) -> tauri::Result<Menu<tauri::Wry>> {
    let back = MenuItem::with_id(app, "back", text.back, true, None::<&str>)?;
    let disable = MenuItem::with_id(app, "disable", text.disable, true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit", text.quit, true, None::<&str>)?;
    Menu::with_items(
        app,
        &[&back, &disable, &PredefinedMenuItem::separator(app)?, &exit],
    )
}

pub fn update_tray(app: &AppHandle, lang: &str) {
    if let (Some(tray), Ok(menu)) = (app.tray_by_id("momo"), menu(app, messages(lang))) {
        let _ = tray.set_menu(Some(menu));
    }
}

pub fn install_tray(app: &AppHandle) -> tauri::Result<()> {
    let mut tray = TrayIconBuilder::with_id("momo")
        .tooltip("momo")
        .menu(&menu(app, current(app))?)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "back" => window::recover(app),
            "disable" => window::disable_click_through(app),
            "exit" => quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(event, TrayIconEvent::DoubleClick { .. }) {
                window::recover(tray.app_handle());
            }
        });
    if cfg!(target_os = "macos") {
        tray = tray.title("momo");
    } else if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    if app
        .global_shortcut()
        .on_shortcut("CommandOrControl+Shift+M", |app, _, event| {
            if event.state == ShortcutState::Pressed {
                window::recover(app);
            }
        })
        .is_err()
    {
        eprintln!("Desktop recovery shortcut unavailable. Use the momo menu to return to chat.");
    }
    Ok(())
}
