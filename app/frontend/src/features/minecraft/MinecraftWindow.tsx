import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { readMinecraftStatus, type GameStatus } from "../../services/minecraftClient";
import { gameWindowId, requestGameWindow, stopGameWindow, type GameWindow } from "../../services/minecraftWindow";
import Button from "../../ui/Button";
import Icon from "../../ui/Icon";
import Select from "../../ui/Select";
import Switch from "../../ui/Switch";

function windowLabel(window: GameWindow) {
  return window.title.trim() || window.name.trim();
}

function optionsFor(targets: GameWindow[]) {
  const labels = targets.map(windowLabel);
  return targets.map((target, index) => ({
    value: gameWindowId(target),
    label: labels.indexOf(labels[index]) === labels.lastIndexOf(labels[index])
      ? labels[index] : `${labels[index]} · #${target.windowId}`,
  }));
}

export default function MinecraftWindow({ game, enabled, vision, busy, onBusy, onStatusError }: {
  game: GameStatus | null;
  enabled: boolean;
  vision: boolean;
  busy: boolean;
  onBusy: (value: boolean) => void;
  onStatusError: () => void;
}) {
  const t = useT();
  const [targets, setTargets] = useState<GameWindow[] | null>(null);
  const [selected, setSelected] = useState("");
  const [control, setControl] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  const working = useRef(false);
  const target = targets?.find((entry) => gameWindowId(entry) === selected);
  const active = game?.active && game.mode === "window";

  useEffect(() => () => {
    pending.current?.abort();
    if (working.current) onBusy(false);
  }, [onBusy]);

  function choose(value: string) {
    setSelected(value);
    setControl(false);
    setError(null);
  }

  function act(operation: "targets" | "start" | "stop") {
    if (working.current) return;
    pending.current?.abort();
    const controller = pending.current = new AbortController();
    const { signal } = controller;
    if (operation === "targets") choose("");

    const run = async (work: () => Promise<unknown>) => {
      if (signal.aborted || working.current) return;
      working.current = true;
      onBusy(true);
      setError(null);
      try {
        const performed = await work();
        if (performed !== false && operation !== "targets") {
          // An already dispatched start/stop can complete after this panel closes.
          if (!signal.aborted) {
            choose("");
            setTargets(null);
          }
          await readMinecraftStatus(true).catch(() => { if (!signal.aborted) onStatusError(); });
        }
      } catch {
        if (!signal.aborted) {
          if (operation !== "stop") {
            choose("");
            setTargets(null);
          }
          setError(`minecraft.window.${operation}Error`);
        }
      } finally {
        working.current = false;
        if (!signal.aborted) onBusy(false);
      }
    };
    if (operation === "stop" && active) {
      void run(() => stopGameWindow(game.generation));
    } else if (operation === "targets") {
      void run(() => requestGameWindow({ operation, receive: setTargets }, signal, run));
    } else if (operation === "start" && target) {
      void run(() => requestGameWindow({ operation: control ? "control" : "observe", target }, signal, run));
    }
  }

  const canMove = active && game.permissions?.includes("game.move");
  return <section className="minecraft-window" aria-label={t("minecraft.window.mode")}>
    {active ? <>
      <strong className="minecraft-window-title" dir="auto" title={game.windowTitle}>
        {game.windowTitle || t("minecraft.window.mode")}
      </strong>
      <div className="minecraft-window-access" role="status">
        <Icon name={canMove ? "gamepad" : "eye"} size={16} />
        {t(canMove ? "minecraft.window.moveAccess" : "minecraft.window.viewAccess")}
      </div>
      <p>{t(canMove ? "minecraft.window.moveExample" : "minecraft.window.viewExample")}</p>
      <Button variant="ghost" disabled={busy} onClick={() => act("stop")}>{t("minecraft.stop")}</Button>
    </> : !vision ? (
      <p role="status">{t("vision.disabled")}</p>
    ) : <>
      <p>{t("minecraft.window.about")}</p>
      {targets?.length ? <>
        <Select label={t("minecraft.window.mode")} value={selected} disabled={busy}
          options={[{ value: "", label: t("minecraft.window.choose") }, ...optionsFor(targets)]} onChange={choose} />
        {target && <div className="minecraft-window-control">
          <span>{t("minecraft.window.control")}</span>
          <Switch title={t("minecraft.window.control")} disabled={busy} on={control} onChange={setControl} />
        </div>}
        {target && <p>{t(control ? "minecraft.window.moveExample" : "minecraft.window.viewExample")}</p>}
        <div className="extension-detail-actions">
          <Button variant="ghost" disabled={busy || !enabled} onClick={() => act("targets")}>{t("minecraft.refresh")}</Button>
          <Button disabled={busy || !enabled || !target} onClick={() => act("start")}>{t("minecraft.start")}</Button>
        </div>
      </> : <>
        {targets && <p role="status">{t("minecraft.window.empty")}</p>}
        <Button disabled={busy || !enabled} onClick={() => act("targets")}>
          <Icon name="desktop" size={16} />{t("minecraft.window.find")}
        </Button>
      </>}
    </>}
    {error && <p role="alert" className="extension-detail-notice">{t(error)}</p>}
  </section>;
}
