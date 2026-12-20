import {ambient} from "../audio/ambient";
import {Button as UiButton} from "@momoyeyu/momo-ui";
import {useEffect, useRef, type CSSProperties} from 'react';
import {useT} from '../i18n';
import {PRESENCE_URL, TITLE_PRESENCE} from '../lib/presenceTransition';
import {mountSignal, type Signal} from './paperSignal';
import './nocturne.css';

const layout = {
  '--portrait-left': TITLE_PRESENCE.left * 100 + '%',
  '--portrait-top': TITLE_PRESENCE.top * 100 + '%',
  '--portrait': TITLE_PRESENCE.width * 100 + '%',
} as CSSProperties;

export default function Nocturne({active}: {active: boolean}) {
  const t = useT();
  const scene = useRef<HTMLDivElement>(null);
  const signal = useRef<Signal | undefined>(undefined);
  useEffect(() => {
    signal.current = mountSignal(scene.current!, () => ambient.sound('heart'));
    return () => {
      signal.current?.dispose();
      signal.current = undefined;
    };
  }, []);
  useEffect(() => { signal.current?.enable(active); }, [active]);
  return (
    <div className="nocturne" style={layout} ref={scene}>
      <div className="orbit" aria-hidden="true">
        <i className="sheet"/><i className="sheet"/><i className="sheet"/><i className="sheet"/>
      </div>
      <div className="sky-seed">
        <img className="title-presence sky-portrait" alt="" aria-hidden="true" draggable={false}
          src={PRESENCE_URL} width={1024} height={1536} decoding="async" />
        <canvas className="sky-lights" aria-hidden="true" />
        <UiButton variant="bare" type="button" className="heartlight" disabled={!active} aria-pressed="false"
          aria-label={t("title.heartLight")} aria-describedby="sky-caption"><i aria-hidden="true"/></UiButton>
        <span id="sky-caption" className="sky-description">{t("title.heartReply")}</span>
      </div>
    </div>
  );
}
