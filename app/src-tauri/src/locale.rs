use crate::{Desktop, quit, window};
use std::sync::Mutex;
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

// The window outlives its background service. An empty language while a
// replacement service opens the profile must not reset the player's choice.
pub struct Locale(Mutex<&'static str>);

fn supported(tag: &str) -> Option<&'static str> {
    let code = tag.split(['-', '_']).next()?;
    ["zh", "en", "ja"]
        .into_iter()
        .find(|lang| lang.eq_ignore_ascii_case(code))
}

impl Locale {
    pub fn new(system: &str) -> Self {
        Self(Mutex::new(supported(system).unwrap_or("en")))
    }

    pub(super) fn resolve(&self, preference: &str) -> Text {
        let mut language = self.0.lock().unwrap();
        if let Some(code) = supported(preference) {
            *language = code;
        }
        messages(&language)
    }
}

fn messages(language: &str) -> Text {
    match language {
        "zh" => Text {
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
        "ja" => Text {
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
    let desktop = app.state::<Desktop>();
    let preference = desktop.runtime().language();
    desktop.locale.resolve(&preference.borrow())
}

pub struct TrayLabels {
    back: MenuItem<tauri::Wry>,
    disable: MenuItem<tauri::Wry>,
    exit: MenuItem<tauri::Wry>,
}

impl TrayLabels {
    // Keep the menu mounted. Some Linux trays cannot replace it after creation.
    pub fn update(&self, text: Text) -> tauri::Result<()> {
        self.back.set_text(text.back)?;
        self.disable.set_text(text.disable)?;
        self.exit.set_text(text.quit)
    }
}

pub fn install_tray(app: &AppHandle) -> tauri::Result<TrayLabels> {
    let text = current(app);
    let back = MenuItem::with_id(app, "back", text.back, true, None::<&str>)?;
    let disable = MenuItem::with_id(app, "disable", text.disable, true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit", text.quit, true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&back, &disable, &PredefinedMenuItem::separator(app)?, &exit],
    )?;
    let mut tray = TrayIconBuilder::with_id("momo")
        .tooltip("momo")
        .menu(&menu)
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
    Ok(TrayLabels {
        back,
        disable,
        exit,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_dialogs_accept_system_language_and_region_variants() {
        for (tag, cancel) in [
            ("zh-CN", "取消"),
            ("ZH-Hant-TW", "取消"),
            ("ja_JP", "キャンセル"),
            ("JA-jp", "キャンセル"),
            ("en-GB", "Cancel"),
            ("fr-FR", "Cancel"),
        ] {
            assert_eq!(Locale::new(tag).resolve("").cancel, cancel, "{tag}");
        }
    }

    #[test]
    fn saved_language_survives_service_replacement_until_a_new_preference_arrives() {
        let profile = Locale::new("en");
        assert_eq!(profile.resolve("ja").back, "会話に戻る");
        assert_eq!(profile.resolve("").quit, "終了");
        assert_eq!(profile.resolve("invalid").retry, "再試行");
        assert_eq!(profile.resolve("zh").disable, "关闭鼠标穿透");
        assert_eq!(profile.resolve("").failed, "momo 无法启动");
        assert_eq!(profile.resolve("en").quit, "Quit");
    }
}
