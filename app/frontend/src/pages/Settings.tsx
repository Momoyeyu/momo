import {Surface} from '@momoyeyu/momo-ui';
import '@momoyeyu/momo-ui/styles.css';
import {useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode} from 'react';
import {useT} from '../i18n';
import {getState, subscribe} from '../lib/store';
import {ttsConfigured} from '../lib/asr';
import {navigate} from '../router';
import {meetingSnapshot, storedMeetingIdentity, subscribeMeeting} from '../services/meetingClient';
import {useIntro} from '../services/introClient';
import Button from '../ui/Button';
import DialogBackButton from '../ui/DialogBackButton';
import GridBackdrop, {type GridBackdropApi} from '../components/GridBackdrop';
import BuiltinResourcesNotice from '../components/BuiltinResourcesNotice';
import PortraitPicker from './settings/PortraitPicker';
import MemoryPanel from './panels/Memory';
import ConfigAction from './settings/ConfigAction';
import DataTransfer from './settings/DataTransfer';
import DesktopSettings from './settings/DesktopSettings';
import McpSettings from './settings/ExtensionsTab';
import GeneralTab from './settings/GeneralTab';
import ModelsTab from './settings/ModelsTab';
import ModsPanel from './settings/ModsPanel';
import VisionSettings from './settings/VisionSettings';
import SoundSettings from './settings/SoundSettings';
import About from './settings/About';
import '../styles/settings.css';
import '../styles/config-document.css';

const chapters = ['language', 'dialogue', 'sound', 'models', 'data', 'operations', 'customize'] as const;
type Chapter = (typeof chapters)[number];
const inset = 24;
const canResumeMeeting = () => meetingSnapshot().state !== 'idle' || !!storedMeetingIdentity();

export default function Settings() {
  const t = useT();
  const {data: intro} = useIntro();
  const state = useSyncExternalStore(subscribe, getState);
  const {llm, tts} = state.settings;
  const llmName = (llm.url.trim() && llm.model.trim()) || t('config.notSet');
  const voiceEngine = tts.engine === "index-tts" ? "IndexTTS" : "GPT-SoVITS";
  const voiceName = ttsConfigured(tts) ? voiceEngine : t('config.notSet');
  const scroll = useRef<HTMLDivElement>(null);
  const grid = useRef<GridBackdropApi>(null);
  const [sheet, setSheet] = useState<'llm' | 'tts' | 'memory' | null>(null);
  function editor(id: NonNullable<typeof sheet>) {
    return {open: sheet === id, onChange: (open: boolean) => setSheet(open ? id : null)};
  }
  const [active, setActive] = useState<Chapter>('language');
  const hasMeeting = useSyncExternalStore(subscribeMeeting, canResumeMeeting);
  const back = intro?.phase === 'return_title' || !hasMeeting ? 'title' : 'chat';
  const guided = !!intro && intro.phase !== 'completed';

  const track = useCallback(() => {
    const el = scroll.current;
    if (!el) return;
    const readingLine = el.scrollTop + inset + 1;
    const maxScroll = el.scrollHeight - el.clientHeight;
    const headings = Array.from(el.querySelectorAll<HTMLElement>('[data-chapter]'));
    // The last heading may be below the reading line when scrolling is clamped.
    const last = maxScroll > 0 && el.scrollTop >= maxScroll - 1
      ? headings.at(-1)
      : headings.filter(section => section.offsetTop <= readingLine).at(-1);
    // During setup only an explicit chapter choice advances the guide.
    // Focusing a field, resizing or reloading notes can also move the scroll pane.
    if (!guided) setActive(last?.dataset.chapter as Chapter ?? 'language');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    grid.current?.setAngle(25 + (reduced ? 0 : el.scrollTop * 0.02));
  }, [guided]);
  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const resize = new ResizeObserver(track);
    resize.observe(el);
    for (const section of el.querySelectorAll('[data-chapter]')) resize.observe(section);
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    media.addEventListener('change', track);
    return () => {resize.disconnect(); media.removeEventListener('change', track);};
  }, [track]);
  function jump(id: Chapter) {
    const el = scroll.current;
    const section = el?.querySelector<HTMLElement>('[data-chapter="'+id+'"]');
    if (!el || !section) return;
    if (guided) setActive(id);
    const smooth = !guided && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({top: section.offsetTop - inset, behavior: smooth ? 'smooth' : 'instant'});
  }
  const content: Record<Chapter, ReactNode> = {
    language: <GeneralTab section="language"/>,
    dialogue: <>
      <GeneralTab section="display"/>
      <section className="config-preview" aria-labelledby="config-dialog-preview">
        <h3 id="config-dialog-preview">{t('config.preview')}</h3>
        <GeneralTab section="preview"/>
      </section>
    </>,
    sound: <SoundSettings general={state.settings.general} tts={tts}
      onConfigure={guided ? undefined : () => setSheet('tts')}/>,
    models: guided ? <>
      <ModelsTab section={intro.phase === 'tts' && intro.configurationValid ? 'tts' : 'llm'}/>
      <BuiltinResourcesNotice/>
    </> : <>
      <ConfigAction {...editor('llm')} model="LLM" label={t('config.llm')} action={t('config.llmAction')} value={llmName} hint={t('settings.llmHint')}>
        <ModelsTab section="llm" embedded/><VisionSettings/>
      </ConfigAction>
      <ConfigAction {...editor('tts')} model="TTS" label={t('config.tts')} action={t('config.ttsAction')} value={voiceName}
        hint={t(tts.engine === "index-tts" ? 'settings.indexTtsHint' : 'settings.ttsHint')}>
        <ModelsTab section="tts" embedded/>
      </ConfigAction>
      <BuiltinResourcesNotice/>
    </>,
    data: <>
      {guided ? <MemoryPanel/> : <ConfigAction {...editor('memory')} label={t('config.memories')} action={t('config.memoriesAction')} icon="backlog"><MemoryPanel/></ConfigAction>}
      <DataTransfer/>
    </>,
    operations: <DesktopSettings/>,
    customize: <div className="config-split config-split-stack">
      <PortraitPicker/>
      <div className="customize-library">
        <ModsPanel/>
        <McpSettings/>
      </div>
    </div>,
  };
  return <div className="settings-page config-document">
    <GridBackdrop angle={25} api={grid}/>
    <header className="config-header">
      <DialogBackButton page onClick={() => navigate(back)}/>
      <h1>{t('settings.title')}</h1>
      <div className="config-bookmarks" aria-hidden="true">
        {chapters.map(id => <i key={id} data-current={active === id || undefined}/>)}
      </div>
    </header>
    <div className="config-layout">
      <div className="config-sidebar">
        <nav className="config-index" aria-label={t('settings.title')}>{chapters.map(id => <Button key={id} data-intro={'tab-' + id}
          aria-controls={'config-' + id} aria-current={active === id ? 'location' : undefined} className={active === id ? 'active' : ''} onClick={() => jump(id)}>{t('config.' + id)}</Button>)}</nav>
        <About/>
      </div>
      <div className="config-scroll" ref={scroll} onScroll={track}>
        {chapters.map(id => <section key={id} data-chapter={id} data-current={active === id || undefined}
          id={'config-' + id} aria-labelledby={'heading-' + id}>
          <h2 id={'heading-' + id}>{t('config.' + id)}</h2><Surface className="config-card">{content[id]}</Surface>
        </section>)}
      </div>
    </div>
  </div>;
}
