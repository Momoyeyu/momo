// 终端对话框：内收的身份/状态行 + 提示符与单句字幕；输入行由 children 提供。
//
// 两处复用，页面差异刻意留在各自 CSS：
//   - 对话页：外层 .dialog-zone 负责贴底定位与入场动画，children 是输入行；
//     状态指示器（.chat-status）由页面自带，从 status 插槽进来与铭牌同排；
//   - 设置页预览：外层 .dialog-preview 负责尺寸覆盖与 --dialog-alpha 注入，无 children。
// 骨架样式（.dialog-box / .nameplate-row / .nameplate / .subtitle）在 styles/chat.css——
// 与封装前一致，页面仍各自 import 自己那份 CSS，这里不额外引样式以免改变打包顺序。
import type { ReactNode, Ref } from "react";
import TerminalPrompt from '../ui/TerminalPrompt';

export default function DialogBox({
  name,
  text,
  status,
  children,
  lang,
  handle,
  collapsed=false,
  typing=false,
  subtitleRef,
}: {
  /** 铭牌文案（说话人显示名，见 backend/resources/soul.md）。 */
  name: string;
  /** 字幕内容：当前句 / 预览文本。 */
  text: ReactNode;
  /** 铭牌右侧的状态标注（对话页的引擎状态；不传则只显示铭牌）。 */
  status?: ReactNode;
  /** 字幕之后的附加内容（对话页的输入行）。 */
  children?: ReactNode;
  lang?: string;
  handle?: ReactNode;
  collapsed?: boolean;
  typing?: boolean;
  subtitleRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div className="dialog-box" lang={lang}>
      {handle}
      <div className="nameplate-row" inert={collapsed}>
        <div className="nameplate">{name}</div>
        {status}
      </div>
      <div ref={subtitleRef} className="subtitle" inert={collapsed}>
        <span className="terminal-output-prompt" aria-hidden="true"><TerminalPrompt/></span>
        <span className="terminal-output-text">{text}{typing&&<span className="dialog-terminal-cursor" aria-hidden="true"/>}</span>
      </div>
      {children}
    </div>
  );
}
