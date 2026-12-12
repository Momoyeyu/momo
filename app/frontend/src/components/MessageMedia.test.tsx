import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import MessageMedia from "./MessageMedia";

afterEach(() => vi.unstubAllGlobals());

it("renders browser clips with lazy controls, preserving encoded IDs and order", () => {
  const html = renderToStaticMarkup(
    <MessageMedia voices={["voice 1", "voice 2"]} />,
  );
  expect(html.match(/<audio /g)).toHaveLength(2);
  expect(html.match(/preload="none"/g)).toHaveLength(2);
  expect(html.indexOf("/api/chat/voice/voice%201")).toBeGreaterThan(-1);
  expect(html.indexOf("/api/chat/voice/voice%202")).toBeGreaterThan(
    html.indexOf("/api/chat/voice/voice%201"),
  );
});

it("does not expose a web voice source on a desktop page", () => {
  vi.stubGlobal("window", { momoDesktop: {} });
  expect(renderToStaticMarkup(<MessageMedia voices={["voice"]} />)).toBe("");
});
