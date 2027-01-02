import { describe, expect, it, vi } from "vitest";
import type { MouseEvent } from "react";
import { Button as UiButton } from "@momoyeyu/momo-ui";
import { ambient } from "../audio/ambient";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Button from "./Button";

type Props = Parameters<typeof Button>[0];

describe("Button 的可操作状态", () => {
  it.each([true, "true", false, "false", undefined] as const)(
    "aria-disabled=%s 保留键盘焦点，禁用时屏蔽回调、冒泡和音效", disabled => {
      const sound = vi.spyOn(ambient, "sound").mockImplementation(() => {});
      try {
        const onClick = vi.fn();
        // Exercise both the sound adapter and the library's native event boundary.
        const action = Button({ "aria-disabled": disabled, onClick, children: "下一步" });
        const button = UiButton(action.props);
        expect(button.props.disabled).toBeUndefined();
        const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() };
        const click = event as unknown as MouseEvent<HTMLButtonElement>;
        button.props.onClickCapture?.(click);
        button.props.onClick?.(click);
        const inactive = disabled === true || disabled === "true";
        expect(onClick).toHaveBeenCalledTimes(inactive ? 0 : 1);
        expect(sound).toHaveBeenCalledTimes(inactive ? 0 : 1);
        expect(event.preventDefault).toHaveBeenCalledTimes(inactive ? 1 : 0);
        expect(event.stopPropagation).toHaveBeenCalledTimes(inactive ? 1 : 0);
      } finally {
        sound.mockRestore();
      }
    },
  );
});

const cls = (props: Props): string | undefined => {
  const html = renderToStaticMarkup(
    createElement(Button, { ...props, children: "x" }),
  );
  return /class="([^"]*)"/.exec(html)?.[1];
};

describe("Button 的类串映射（必须与封装前的 className 逐字一致）", () => {
  it("标准组合", () => {
    // 封装前的实心按钮：完全没有 className 属性
    expect(cls({})).toBeUndefined();
    expect(cls({ variant: "ghost" })).toBe("ghost");
    expect(cls({ size: "sm" })).toBe("small");
    expect(cls({ variant: "ghost", size: "sm" })).toBe("ghost small");
  });

  it("className 逃生口：页面私有类原样拼在末尾", () => {
    expect(cls({ variant: "ghost", className: "key-toggle" })).toBe(
      "ghost key-toggle",
    );
    expect(cls({ variant: "ghost", className: "key-toggle", size: "sm" })).toBe(
      "ghost small key-toggle",
    );
    // 整块私有形态（无 ghost/small）：类串就是 className 本身
    expect(cls({ className: "tb" })).toBe("tb");
    expect(cls({ className: "menu-item" })).toBe("menu-item");
    expect(cls({ variant: "ghost", size: "sm", className: "slot-del" })).toBe(
      "ghost small slot-del",
    );
  });

  it("type 默认为 button，可覆盖；其余原生属性透传", () => {
    const html = renderToStaticMarkup(
      createElement(Button, { disabled: true, title: "t", children: "x" }),
    );
    expect(html).toContain('type="button"');
    expect(html).toContain("disabled");
    expect(html).toContain('title="t"');
    expect(
      renderToStaticMarkup(
        createElement(Button, { type: "submit", children: "x" }),
      ),
    ).toContain('type="submit"');
  });
});
