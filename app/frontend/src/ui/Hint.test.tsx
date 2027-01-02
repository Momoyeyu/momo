// 静态标记验证。鼠标、触控和键盘交互由浏览器覆盖。
//
// 关注点：说明必须同时挂在两处 ——
//   data-tip（公共提示浮层，给鼠标用户）
//   aria-description（读屏直接获取说明，不把整段文字当作操作名）
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import Hint from "./Hint";

describe("Hint", () => {
  const TEXT = "登记外部 MCP server 后，它的工具会从下一轮对话起可用";

  it("说明同时挂在 data-tip 与 aria-description 上", () => {
    const html = renderToStaticMarkup(createElement(Hint, { text: TEXT }));
    expect(html).toContain(`data-tip="${TEXT}"`);
    expect(html).toContain(`aria-description="${TEXT}"`);
  });

  it("操作名只包含当前字段，说明可由读屏单独获取", () => {
    const html = renderToStaticMarkup(createElement(Hint, { label: "语音轻纠错", text: TEXT }));
    expect(html).toContain('aria-label="查看「语音轻纠错」详情"');
    expect(html).not.toContain(`aria-label="${TEXT}"`);
  });

  it("默认朝上弹；贴顶的元素传 side=\"down\" 才用 .tip-b", () => {
    const up = renderToStaticMarkup(createElement(Hint, { text: TEXT }));
    expect(up).toContain('class="momo-help hint tip tip-l"');
    expect(up).not.toContain("tip-b");

    const down = renderToStaticMarkup(
      createElement(Hint, { text: TEXT, side: "down" }),
    );
    expect(down).toContain('class="momo-help hint tip tip-l tip-b"');
  });

  it("问号是可从键盘操作且不会提交表单的按钮", () => {
    const html = renderToStaticMarkup(createElement(Hint, { text: TEXT }));
    expect(html).toContain('<button');
    expect(html).toContain('type="button"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('role="img"');
  });

  it("用图标画圆与问号（不是 CSS 圆环 + 文字问号）", () => {
    // 图标自带圆环：问号天然居中、线宽与圆环统一，且随尺寸缩放
    const html = renderToStaticMarkup(createElement(Hint, { text: TEXT }));
    expect(html).toContain("<svg");
    expect(html).toContain("<circle");
    expect(html).toContain('stroke="currentColor"');
  });
});
