import { useState, useSyncExternalStore } from "react";
import { useT } from "../../i18n";
import { getAvatarId, subscribe, update } from "../../lib/store";
import { PORTRAITS, type PortraitId } from "../../portraits/cast";
import PortraitImage from "../../portraits/PortraitImage";
import { getStage } from "../../stage/stage";
import Button from "../../ui/Button";
import Icon from "../../ui/Icon";
import "../../styles/portrait-picker.css";

// The print reacts to a reader without borrowing the actor or interrupting a reply.
function PortraitPrint({ id }: { id: PortraitId }) {
  const [peek, setPeek] = useState(false);
  const [decoded, setDecoded] = useState(false);
  function greet() {
    if (!matchMedia("(prefers-reduced-motion: reduce), (prefers-reduced-data: reduce)").matches) {
      setPeek(true);
    }
  }
  return <span className="portrait-print" aria-hidden="true" onPointerEnter={greet}>
    <PortraitImage portrait={id} plate="listen" draggable={false} decoding="async" alt=""/>
    {peek && <PortraitImage portrait={id} plate="happy" draggable={false} decoding="async"
      alt="" className="portrait-greeting" data-ready={decoded || undefined} onLoad={() => setDecoded(true)}/>}
  </span>;
}

export default function PortraitPicker() {
  const t = useT();
  const chosen = useSyncExternalStore(subscribe, getAvatarId);
  const stage = getStage();
  const {id: visible, failed, loading} = useSyncExternalStore(stage.observeDisplay, stage.getDisplay);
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
      {PORTRAITS.map(id => {
        const name = t("avatar." + id);
        const label = id.slice(-2).toUpperCase();
        const current = id === chosen;
        const retry = id === failed;
        const temporary = !current && id === visible && !!failed;
        return <Button key={id} className="portrait-choice" data-appearance={id}
          aria-label={t(retry ? "avatar.retry" : "avatar.useName", {name: label + " · " + name})}
          aria-pressed={current} aria-busy={current && loading || undefined}
          data-failed={retry || undefined} onClick={() => choose(id)}>
          <PortraitPrint id={id}/>
          <span className="portrait-stub"><b>{label}</b><span>{name}</span></span>
          {(retry || visible === id) && <span className="portrait-seal">
            <Icon name={retry ? "retry" : "check"} size={16}/>
            <span>{t(temporary ? "avatar.temporary" : retry ? "modManager.retry" : "avatar.inUse")}</span>
          </span>}
        </Button>;
      })}
    </div>
  </section>;
}
