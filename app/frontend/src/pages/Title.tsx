import {useLayoutEffect, useRef, useState} from "react";
import {useTitleBoot} from "../features/meeting/useTitleBoot";
import {pausePersistence} from "../lib/store";
import {currentRoute, navigate} from "../router";
import {useT} from "../i18n";
import TerminalTagline from "../components/TerminalTagline";
import Nocturne from "../art/Nocturne";
import EcgCanvas from "../components/EcgCanvas";
import Button from "../ui/Button";
import Icon from "../ui/Icon";
import "../styles/title.css";

const tickets = [
  {action:"boot", label:"title.start", hint:"boot", icon:"M4 5h14v12H4z M7 8l3 3-3 3m5 0h3"},
  {action:"settings", label:"title.config", hint:"config", icon:"M4 7h14M4 15h14M8 4v6m7 2v6"},
  {action:"quit", label:"title.quit", hint:"exit", icon:"M11 3v8 M6.5 5.5a7.5 7.5 0 1 0 9 0"},
] as const;

export default function Title({active}: {active:boolean}) {
  const t = useT();
  const {starting, boot, error} = useTitleBoot(active);
  const quit = window.momoDesktop?.quit;
  const [exit, setExit] = useState<"idle"|"closing"|"failed">("idle");
  const closing = useRef(false);
  // The title can stay mounted during a transition. A later visit must not
  // inherit this request if autosave finishes after the player navigates away.
  useLayoutEffect(() => () => { closing.current = false; }, [active]);
  const busy = starting || exit === "closing";
  const failure = exit === "failed" ? "title.quitFailed" : error;

  async function choose(action: typeof tickets[number]["action"]) {
    if (!active || busy || closing.current || currentRoute() !== "title") return;
    if (action === "boot") {
      setExit("idle");
      return boot();
    }
    if (action === "settings") return navigate("settings");
    if (!quit) return;

    // Commit edits still in the autosave queue before Electron stops the runtime.
    closing.current = true;
    setExit("closing");
    let resume: (() => void) | undefined;
    try {
      resume = await pausePersistence();
      if (closing.current && currentRoute() === "title") await quit();
      else setExit("idle");
    } catch {
      setExit("failed");
    } finally {
      closing.current = false;
      resume?.();
    }
  }

  return (
    <div data-intro="celebration" className="title-screen">
      <EcgCanvas />
      <header className="title-brand">
        <h1 className="title-logo" aria-label="momo"><img className="title-brand-mark" src="/brand/momo-mark.svg" alt="" draggable={false} /><img className="title-brand-wordmark" src="/brand/momo-wordmark.svg" alt="momo" draggable={false} /></h1>
        <div className="title-rule" />
        <TerminalTagline key={t("title.tagline")} text={t("title.tagline")} active={active}/>
      </header>

      <nav className="title-menu">
        {tickets.map(({action, label, hint, icon}, i) => {
          if (action === "quit" && !quit) return null;
          const pending = action === "boot" ? starting : action === "quit" && exit === "closing";
          return <Button
            key={action}
            data-intro={action}
            className="menu-item"
            sound={false}
            style={{ animationDelay: `${0.12 + i * 0.08}s` }}
            onClick={() => void choose(action)}
            disabled={busy}
            aria-busy={pending || undefined}
          >
            <span className="mi-orn" aria-hidden="true">
              {pending ? <Icon name="progress"/> : <svg viewBox="0 0 22 22" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d={icon}/>
              </svg>}
            </span>
            <span className="mi-label">{t(action === "boot" && starting ? "title.starting" : label)}</span>
            <span className="mi-hint" lang="en" aria-hidden={action === "quit" || undefined}>{hint}</span>
          </Button>;
        })}
      </nav>
      <Nocturne active={active && !busy} />
      <span className="title-boot-status" role="status">{starting ? t("meeting.entering") : ""}</span>
      {!busy && failure && <p className="title-boot-error" role="alert">{t(failure)}</p>}
    </div>
  );
}
