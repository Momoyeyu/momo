import {useTitleBoot} from '../features/meeting/useTitleBoot';
// 回到同一个 momo。进入见面不清空记录，也不恢复另一条时间线。
import {navigate} from "../router";
import {useT} from "../i18n";
import TerminalTagline from "../components/TerminalTagline";
import EcgCanvas from "../components/EcgCanvas";
import Button from "../ui/Button";
import Icon from "../ui/Icon";
import {PRESENCE_URL,TITLE_PRESENCE} from "../lib/presenceTransition";
import "../styles/title.css";

export default function Title({active}: {active:boolean}) {
  const t = useT();
  const {starting, boot, error} = useTitleBoot(active);
  const items = [
    {key: "boot", labelKey: "title.start", hint: "boot", onClick: () => void boot()},
    {key: "config", labelKey: "title.config", hint: "config", onClick: () => navigate("settings")},
  ];

  return (
    <div data-intro="celebration" className="title-screen">
      <EcgCanvas />
      <img className="title-presence" src={PRESENCE_URL} style={{left:`${TITLE_PRESENCE.left*100}%`,top:`${TITLE_PRESENCE.top*100}%`,width:`${TITLE_PRESENCE.width*100}%`}} width="1024" height="1536" alt="" aria-hidden="true" decoding="async" draggable={false} />
      <header className="title-brand">
        <h1 className="title-logo" aria-label="momo"><img className="title-brand-mark" src="/brand/momo-mark.svg" alt="" draggable={false} /><img className="title-brand-wordmark" src="/brand/momo-wordmark.svg" alt="momo" draggable={false} /></h1>
        <div className="title-rule" />
        <TerminalTagline key={t("title.tagline")} text={t("title.tagline")} active={active}/>
      </header>

      <nav className="title-menu">
        {items.map((m, i) => {
          const pending = m.key === "boot" && starting;
          return <Button
            key={m.key}
            data-intro={m.key === "config" ? "settings" : "boot"}
            className="menu-item"
            style={{ animationDelay: `${0.12 + i * 0.08}s` }}
            onClick={m.onClick}
            disabled={starting}
            aria-busy={pending || undefined}
          >
            <span className="mi-orn" aria-hidden="true">
              {pending ? <Icon name="progress"/> : <svg viewBox="0 0 22 22" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d={m.key === "boot" ? "M4 5h14v12H4z M7 8l3 3-3 3m5 0h3" : "M4 7h14M4 15h14M8 4v6m7 2v6"}/>
              </svg>}
            </span>
            <span className="mi-label">{t(pending ? "title.starting" : m.labelKey)}</span>
            <span className="mi-hint" lang="en">{m.hint}</span>
          </Button>;
        })}
      </nav>
      <span className="title-boot-status" role="status">{starting ? t("meeting.entering") : ""}</span>
      {error && <p className="title-boot-error" role="alert">{t(error)}</p>}
    </div>
  );
}
