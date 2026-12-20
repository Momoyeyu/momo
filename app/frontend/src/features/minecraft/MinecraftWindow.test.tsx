import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { GameStatus } from "../../services/minecraftClient";
import MinecraftWindow from "./MinecraftWindow";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));

const render = (game: GameStatus | null, enabled = true, vision = true) => renderToStaticMarkup(
  <MinecraftWindow game={game} enabled={enabled} vision={vision} busy={false} onBusy={vi.fn()} onStatusError={vi.fn()} />,
);

it("explains the missing vision setting before requesting screen access", () => {
  const html = render(null, true, false);
  expect(html).toContain("vision.disabled");
  expect(html).not.toContain("minecraft.window.find");
});

it("waits for a window choice before offering input or start", () => {
  const html = render(null, false);
  expect(html).toContain("minecraft.window.find");
  expect(html).toContain("disabled");
  expect(html).not.toContain('role="switch"');
  expect(html).not.toContain("minecraft.start");
});

it.each([true, false])("shows the host's current window grant and keeps stop accessible (move=%s)", move => {
  const html = render({
    mode: "window", active: true, generation: 8, windowTitle: "Minecraft <Test>",
    paused: false, autonomous: false, decisionNeeded: false, tasks: [], goal: null,
    permissions: move ? ["game.observe", "game.move"] : ["game.observe"],
  }, false, false);
  expect(html).toContain("Minecraft &lt;Test&gt;");
  expect(html).toContain(move ? "minecraft.window.moveAccess" : "minecraft.window.viewAccess");
  expect(html).toContain(move ? "minecraft.window.moveExample" : "minecraft.window.viewExample");
  expect(html).toContain("minecraft.stop");
  expect(html).not.toContain("disabled");
  expect(html).not.toContain("minecraft.start");
  expect(html).not.toContain("minecraft.pausePlay");
});
