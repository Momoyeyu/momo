const messages = {
  en: {
    cancel: "Cancel",
    open: "Open in browser",
    share: "Choose a screen or window to share",
    stopped: "momo’s background service stopped",
    reconnect:
      "Restart momo to reconnect. Activities won’t resume automatically.",
    failed: "momo could not start",
    help: "Check that all required files are installed and no other process is using the data folder.",
    retry: "Retry",
    quit: "Quit",
    returnToChat: "Back to chat",
    disableClickThrough: "Disable click-through",
  },
  zh: {
    cancel: "取消",
    open: "在浏览器中打开",
    share: "选择要共享的屏幕或窗口",
    stopped: "momo 的后台服务已停止",
    reconnect: "请重新启动 momo 以恢复连接。活动不会自动恢复。",
    failed: "momo 无法启动",
    help: "请检查安装文件是否完整、数据目录是否被其他程序占用。",
    retry: "重试",
    quit: "退出",
    returnToChat: "返回对话",
    disableClickThrough: "关闭鼠标穿透",
  },
  ja: {
    cancel: "キャンセル",
    open: "ブラウザで開く",
    share: "共有する画面またはウィンドウを選択",
    stopped: "momo のバックグラウンドサービスが停止しました",
    reconnect:
      "momo を再起動して再接続してください。進行中のアクティビティは自動では再開されません。",
    failed: "momo を起動できませんでした",
    help: "必要なファイルがすべてインストールされているか、データフォルダを別のプロセスが使用していないか確認してください。",
    retry: "再試行",
    quit: "終了",
    returnToChat: "会話に戻る",
    disableClickThrough: "クリック透過を解除",
  },
};
export type DialogTexts = typeof messages.en;
export function dialogLocale(locale: string): keyof typeof messages {
  const language = locale.toLowerCase().split(/[-_]/)[0];
  return language === "zh" || language === "ja" ? language : "en";
}

/** Runtime notifications carry the language alone. Keep it across worker restarts. */
export function createDialogTexts(
  osLocale: string,
  preference: () => string | undefined,
) {
  let selected = dialogLocale(osLocale);
  return async () => {
    const language = preference();
    if (language === "zh" || language === "ja" || language === "en")
      selected = language;
    return messages[selected];
  };
}
