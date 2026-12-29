import {useState} from "react";
import {useT} from "../../i18n";
import Button from "../../ui/Button";
import DialogBackButton from "../../ui/DialogBackButton";
import Icon from "../../ui/Icon";
import Modal from "../../ui/Modal";
import "../../styles/about.css";

declare const __MOMO_VERSION__: string;
declare const __MOMO_LICENSE__: string;
declare const __MOMO_NOTICES__: string;

const documents = {license: __MOMO_LICENSE__, notices: __MOMO_NOTICES__};
type DocumentId = keyof typeof documents;

/** Keep addresses readable and selectable. They are text, never live navigation. */
function inline(line: string) {
  return line.split(/(\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)|`[^`]+`)/g).map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`")) return <code key={i}>{part.slice(1, -1)}</code>;
    const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
    return link ? <span key={i}>{link[1]} <code>({link[2]})</code></span> : part;
  });
}

// The two shipped Markdown files contain headings, lists and a two-column
// attribution table. Stack its cells on small screens. Preserve other text.
function NoticeText({source}: {source: string}) {
  return source.trim().split(/\r?\n\s*\r?\n/).map((block, i) => {
    if (block.startsWith("# ")) return <h3 key={i}>{block.slice(2)}</h3>;
    if (block.startsWith("## ")) return <h4 key={i}>{block.slice(3)}</h4>;
    const lines = block.split(/\r?\n/);
    if (lines.every(line => line.startsWith("- "))) {
      return <ul key={i}>{lines.map((line, j) => <li key={j}>{inline(line.slice(2))}</li>)}</ul>;
    }
    if (lines.every(line => line.startsWith("|") && line.endsWith("|")) &&
        /^\|\s*-+\s*\|\s*-+\s*\|$/.test(lines[1])) {
      return <dl key={i}>{lines.map((line, j) => {
        if (j === 1) return null;
        const cells = line.slice(1, -1).split("|");
        return <div key={j}><dt>{inline(cells[0].trim())}</dt><dd>{inline(cells.slice(1).join("|").trim())}</dd></div>;
      })}</dl>;
    }
    return <p key={i}>{inline(block)}</p>;
  });
}

export default function About() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [reading, setReading] = useState<DocumentId | null>(null);
  const close = () => setOpen(false);
  const back = () => setReading(null);
  const title = t("about.title");
  const version = t("about.version", {version: __MOMO_VERSION__});
  return <>
    <Button className="about-entry" aria-haspopup="dialog" data-intro="about" onClick={event => {
      // WebKit does not always focus a button on tap. The modal restores that focus.
      event.currentTarget.focus({preventScroll:true});
      setOpen(true);
    }}>
      <img alt="" src="/brand/momo-mark.svg"/>{title}
    </Button>
    {open && <Modal className="config-modal about-dialog" label={title} onClose={close}>
      <header className="config-modal-head settings-dialog-heading">
        <DialogBackButton onClick={close}/>
        <h2>{title}</h2>
        <b role="note" aria-label={version}>v{__MOMO_VERSION__}</b>
      </header>
      <div className="config-modal-body about-body">
        <div className="about-signature">
          <img src="/brand/momo-mark.svg" alt=""/>
          <div><strong>momo</strong><span>{t("about.author")} Momoyeyu</span></div>
        </div>
        <p>{t("about.personal")} {t("about.restrictions")} {t("about.thirdParty")}</p>
        <div className="about-documents">
          {(["license","notices"] as const).map(id =>
            <Button key={id} aria-haspopup="dialog" onClick={event => {
              event.currentTarget.focus({preventScroll:true});
              setReading(id);
            }}>
              <Icon name={id === "license" ? "notebook" : "backlog"}/>{t("about." + id)}
            </Button>)}
        </div>
        <small>© 2026 Momoyeyu</small>
      </div>
      {reading && <Modal className="config-modal about-dialog about-reader" label={t("about." + reading)} onClose={back}>
        <header className="config-modal-head settings-dialog-heading">
          <DialogBackButton onClick={back}/>
          <h2>{t("about." + reading)}</h2>
        </header>
        <article className="config-modal-body about-text" tabIndex={0} data-dialog-focus=""
          aria-label={t("about." + reading)}>
          <NoticeText source={documents[reading]}/>
        </article>
      </Modal>}
    </Modal>}
  </>;
}
