import { useState, useSyncExternalStore } from "react";
import { useT } from "../../i18n";
import { getAvatarId, subscribe, update } from "../../lib/store";
import { PORTRAITS, type PortraitId } from "../../portraits/cast";
import PortraitImage from "../../portraits/PortraitImage";
import { getStage, type StageDisplay } from "../../stage/stage";
import Button from "../../ui/Button";
import Icon from "../../ui/Icon";
import "../../styles/portrait-picker.css";

// The print reacts to a reader without borrowing the actor or interrupting a reply.
function PortraitChoice({ id, selected, display, onChoose }: {
  id: PortraitId;
  selected: boolean;
  display: StageDisplay;
  onChoose: (id: PortraitId) => void;
}) {
  const retry = display.failed === id;
  const visible = display.id === id;
  const temporary = visible && !selected && display.failed;
  const t = useT();
  const name = t("avatar." + id);
  const label = id.slice(-2).toUpperCase();
  const [peek, setPeek] = useState(false);
  const [decoded, setDecoded] = useState(false);
  function greet() {
    if (!matchMedia("(prefers-reduced-motion: reduce), (prefers-reduced-data: reduce)").matches) {
      setPeek(true);
    }
  }
  return <Button className="portrait-choice" data-appearance={id}
    aria-label={t(retry ? "avatar.retry" : "avatar.useName", {name: label + " · " + name})}
    aria-pressed={selected} aria-busy={selected && display.loading || undefined}
    data-failed={retry || undefined} onClick={() => onChoose(id)} onPointerEnter={greet} onFocus={greet}>
    <span className="portrait-print" aria-hidden="true">
      <PortraitImage portrait={id} plate="listen" draggable={false} decoding="async" alt=""/>
      {peek && <PortraitImage portrait={id} plate="happy" draggable={false} decoding="async"
        alt="" className="portrait-greeting" data-ready={decoded || undefined} onLoad={() => setDecoded(true)}/>}
    </span>
    <span className="portrait-stub"><b>{label}</b><span>{name}</span></span>
    {(retry || visible) && <span className="portrait-seal">
      <Icon name={retry ? "retry" : "check"} size={16}/>
      <span>{t(temporary ? "avatar.temporary" : retry ? "modManager.retry" : "avatar.inUse")}</span>
    </span>}
  </Button>;
}

export default function PortraitPicker() {
  const t = useT();
  const chosen = useSyncExternalStore(subscribe, getAvatarId);
  const stage = getStage();
  const display = useSyncExternalStore(stage.observeDisplay, stage.getDisplay);
  const { failed, loading } = display;
  const status = loading ? t("performance.loading")
    : failed ? t("avatar.unavailable") : null;

  function choose(id: PortraitId) {
    // StageCanvas follows the store. Retry explicitly only if the selection did not change.
    if (id !== chosen) update({avatarId: id});
    else if (id === failed) void stage.loadAvatar(id).catch(() => {});
  }

  return <section className="portrait-picker" aria-labelledby="portrait-heading">
    <header>
      <h3 id="portrait-heading">{t("config.avatar")}</h3>
      <span role="status">{status}</span>
    </header>
    <div className="portrait-pair">
      {PORTRAITS.map(id => <PortraitChoice key={id} id={id} selected={id === chosen}
        display={display} onChoose={choose}/>)}
    </div>
  </section>;
}
