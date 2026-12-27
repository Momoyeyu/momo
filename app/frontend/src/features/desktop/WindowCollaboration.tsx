import {Button as UiButton} from "@momoyeyu/momo-ui";
import {useEffect, useId, useRef, useState, useSyncExternalStore} from "react";
import {createPortal} from "react-dom";
import {setDesktopPanel, useDesktopWindow} from "../../services/desktopWindow";
import {useT} from "../../i18n";
import {currentFollowIssue, currentWindowPreferences, setWindowPreferences, subscribeDesktopVisit,
  type WindowPreferences} from "../../services/desktopPresence";
import Button from "../../ui/Button";
import Icon from "../../ui/Icon";
import Switch from "../../ui/Switch";
import Hint, {ownsHelp} from "../../ui/Hint";
import "../../styles/window-collaboration.css";

const speeds = ["deliberate", "balanced", "fast"] as const;

/** A nonmodal, visit-scoped panel. The emergency stop stays outside and reachable. */
export default function WindowCollaboration({onError}: {onError: () => void}) {
  const t = useT();
  const value = useSyncExternalStore(subscribeDesktopVisit, currentWindowPreferences);
  const issue = useSyncExternalStore(subscribeDesktopVisit, currentFollowIssue);
  const {panel: layout} = useDesktopWindow();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = useId();
  const beside = (layout?.width ?? 0) >= 230;
  const close = () => {
    setOpen(false);
    trigger.current?.focus({preventScroll: true});
  };
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!(e.target instanceof Node) || panel.current?.contains(e.target) ||
          trigger.current?.contains(e.target) || ownsHelp(panel.current, e.target)) return;
      setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing && !e.repeat) {
        e.preventDefault();
        close();
      }
    };
    // The native side column keeps the panel clear of the player's portrait.
    // A narrower display still has an inline fallback next to the rail.
    void setDesktopPanel(true).catch(() => {});
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      void setDesktopPanel(false).catch(() => {});
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  useEffect(() => {
    if (open) panel.current?.focus({preventScroll:true});
  }, [open, beside]);

  const update = async (change: Partial<WindowPreferences>) => {
    if (saving) return;
    setSaving(true);
    try { await setWindowPreferences({...value, ...change}); }
    catch { onError(); }
    finally { setSaving(false); }
  };
  const title = t("windowSession.title");
  const live = t("windowSession.live");
  const sheet = open && <div id={id} ref={panel} className={`pet-window-options${beside ? " is-beside" : ""}`} role="dialog" tabIndex={-1}
      data-pet-interactive aria-label={title} aria-busy={saving}>
      <header>
        <strong>{title}</strong>
        <Button className="pet-icon" aria-label={t("common.close")} onClick={close}><Icon name="close"/></Button>
      </header>
      <div className="pet-window-follow">
        <span>{live}<Hint label={live} text={t("windowSession." + (issue ?? "liveHint"))}/></span>
        <Switch title={live} on={value.liveWindow} disabled={saving || !!issue}
          onChange={liveWindow => void update({liveWindow})}/>
      </div>
      <span className="pet-window-speed-label">{t("windowSession.speed")}</span>
      <div className="pet-window-speeds" role="group" aria-label={t("windowSession.speed")}>
        {speeds.map(actionSpeed =>
          <Button key={actionSpeed} aria-pressed={value.actionSpeed === actionSpeed} disabled={saving}
            onClick={() => {if (value.actionSpeed !== actionSpeed) void update({actionSpeed});}}>
            {t("windowSession." + actionSpeed)}
          </Button>)}
      </div>
    </div>;
  return <>
    <UiButton ref={trigger} variant="bare" className={`tb tip${open || value.liveWindow ? " is-active" : ""}`}
      type="button" aria-label={title} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      data-tip={open ? undefined : title} data-tip-detail={value.liveWindow ? live : undefined}
      onClick={() => setOpen(previous => !previous)}>
      <Icon name="eye"/>
    </UiButton>
    {beside ? createPortal(sheet, document.body) : sheet}
  </>;
}
