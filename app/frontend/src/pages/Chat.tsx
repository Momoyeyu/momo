import {Button as UiButton} from "@momoyeyu/momo-ui";
import {useScene} from '../portraits/useScene';
import ProactiveResponseToggle from '../components/ProactiveResponseToggle';
import DesktopPetControls from '../components/DesktopPetControls';
import {useDesktopWindow} from '../services/desktopWindow';
import {bindPetInputToggle} from '../services/desktopInput';
import ExtensionActivities from './ExtensionActivities';
import {useMeetingDraft} from '../chat/MeetingDraft';
import '../styles/images.css';
import DialogDrawer from '../phone/DialogDrawer';
import DialogHandle from '../phone/DialogHandle';
import {introSnapshot, refreshIntro, useIntro} from "../services/introClient";
// 对话页：VN 式对话框（铭牌 + 字幕 + 输入 + 快捷栏）。
// 历史不在本页展示，走 backlog 子页（#/backlog）。
// 引擎是应用级单例：离开本页回合不中断，回来即恢复显示。

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import {
  attachEngine,
  detachEngine,
  getChatEngine,
  subscribeTranscript,
} from "../chat/engineInstance";
import type { EngineHandlers } from "../chat/engineInstance";
import { lastLocalAssistant } from "../chat/transcript";
import type { ChatStatus } from "../lib/types";
import { consumeKeyboardFocus, navigate } from "../router";
import { useT, resolveChatLang } from "../i18n";
import { chatErrorText } from "../i18n/chatError";
import { ServiceError } from "../lib/errors";
import { getState, updateGeneral, speakerName, subscribe } from "../lib/store";
import { ttsConfigured } from "../lib/asr";
import Button from "../ui/Button";
import Icon from "../ui/Icon";
import {phoneSource} from "../lib/phoneActivity";
import {platformName} from "../lib/socialDisplay";
import PhoneSurface from "../phone/PhoneSurface";
import FirstMeeting from "../components/FirstMeeting";
import DialogBox from "../components/DialogBox";
import "../styles/chat.css";
import {ActivityLine} from "../art/ToolPerformance";
import ReplyLight from "../art/ReplyLight";
import MemoryBookmark from "../art/MemoryBookmark";
import {controlAttention,meetingIdentity,type AttentionState} from '../services/meetingClient';
import {warmCapture} from '../effects/captureStage';
import TerminalPrompt from '../ui/TerminalPrompt';

const STATUS_LABEL_KEYS: Record<ChatStatus, string> = {
  idle: "chat.idle",
  listening: "chat.listening",
  thinking: "chat.thinking",
  speaking: "chat.speaking",
};

/** Only the caption changes on a typewriter tick. Keep the input, toolbar and
 * phone outside this subscription, including when the transcript receives ACKs. */
function Subtitle({streaming, nameSaved, viewport}: {
  streaming: boolean; nameSaved: boolean; viewport: RefObject<HTMLDivElement | null>;
}) {
  const engine = getChatEngine();
  const text = useSyncExternalStore(subscribeTranscript, () => {
    if (engine.display || streaming) return engine.display || "…";
    // After the player answered, the preceding question is no longer a prompt.
    return nameSaved ? "" : lastLocalAssistant(engine.history)?.text ?? "";
  });
  // Measure on reflow, not once per revealed character. The surrounding
  // DialogBox owns the ref, which is attached after this child mounts.
  const position = useRef<"start" | "tail" | "reading">("start");
  const previous = useRef("");
  useEffect(() => {
    const area = viewport.current;
    const line = area?.querySelector(".terminal-output-text");
    if (!area || !line) return;
    const read = () => {
      position.current = area.scrollHeight - area.clientHeight - area.scrollTop < 2 ? "tail" : "reading";
    };
    const layout = new ResizeObserver(() => {
      const height = area.scrollHeight;
      if (height > area.clientHeight + 1) {
        area.tabIndex = 0;
        if (position.current === "tail") area.scrollTop = height;
      } else {
        area.removeAttribute("tabindex");
      }
    });
    layout.observe(area);
    layout.observe(line);
    area.addEventListener("scroll", read);
    return () => { layout.disconnect(); area.removeEventListener("scroll", read); };
  }, [viewport]);

  useLayoutEffect(() => {
    // A restored or instant reply opens at its beginning. Only a growing
    // line follows the typewriter, and scrolling back suspends that follow.
    const last = previous.current;
    previous.current = text;
    if (text === last) return;
    if (!last || !text.startsWith(last)) {
      position.current = "start";
      if (viewport.current) viewport.current.scrollTop = 0;
    } else if (streaming && position.current === "start") {
      position.current = "tail";
    }
  }, [text, streaming, viewport]);
  return text || <span className="muted">……</span>;
}

export default function Chat({active,attention,leaseId,onHome}: {active: boolean;attention:AttentionState;leaseId:string;onHome:()=>void}) {
  const t = useT();
  const desktopWindow=useDesktopWindow();
  const [phoneOpen,setPhoneOpen]=useState(false),[phoneClose,setPhoneClose]=useState(0);
  useEffect(()=>{if(desktopWindow.mode==='pet')setPhoneClose(value=>value+1);},[desktopWindow.mode]);
  const intro=useIntro();
  const introActive=!!intro.data && intro.data.phase!=="completed";
  // 角色名/通用设置跟随 store（切换语言、改名、状态开关即时生效）。
  const preferences=useSyncExternalStore(subscribe, getState).settings.general;
  const name = speakerName();
  const showStatus = getState().settings.general.showStatus;
  const ttsReady = ttsConfigured(getState().settings.tts);
  const [status, setStatus] = useState<ChatStatus>(getChatEngine().status);
  const [micOn, setMicOn] = useState(getChatEngine().listening);
  const muted=preferences.voiceMuted===true;
  const [streamActive, setStreamActive] = useState(false);
  const [error, setError] = useState<Error | "vision.disabled" | "attention.controlError" | null>(null);
  const [modelError, setModelError] = useState(false);
  const {input,setInput,drafts,imageSending,setImageSending,draftOwner} = useMeetingDraft();
  const editor = useRef<HTMLInputElement>(null);
  const held = useSyncExternalStore(subscribeTranscript, () => getChatEngine().heldDrafts);
  const restoreDraftLabel = t("chat.restoreDraft",{count:String(held)});
  const renderedOwner = meetingIdentity();
  const imagesEnabled=!!getState().settings.llm.vision&&!introActive;
  const petCollapsed=preferences.petDialogCollapsed!==false;
  const closeUp=desktopWindow.mode==='pet'?preferences.petCloseUp===true:preferences.chatCloseUp!==false;
  const toggleFrame=()=>updateGeneral(desktopWindow.mode==='pet'?{petCloseUp:!closeUp}:{chatCloseUp:!closeUp});
  const collapsed=desktopWindow.mode==='pet'?petCollapsed:phoneOpen;
  const [controlling,setControlling]=useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const subtitle = useRef<HTMLDivElement>(null);
  const resumeInput = useRef(false);
  useEffect(() => {
    if (phoneOpen || !resumeInput.current) return;
    resumeInput.current = false;
    if (active && desktopWindow.mode === 'chat') {
      editor.current?.focus({preventScroll: true});
    }
  }, [phoneOpen, active, desktopWindow.mode]);
  useEffect(()=>{
    if(!active)return;
    // Warm only static fonts/library, never a user's conversation screenshot.
    const timer=setTimeout(()=>{const stage=dialog.current?.closest<HTMLElement>('.app-stage');if(stage)void warmCapture(stage);},200);
    return()=>clearTimeout(timer);
  },[active]);
  const [entered, setEntered] = useState(false);
  // Follow the actual CSS animation rather than a second, competing timer.
  // No animations (reduced motion) resolves immediately; cancelled entries
  // cannot unlock a newer page or start the first meeting behind its cover.
  useEffect(() => {
    setEntered(false);
    if (!active) return;
    let cancelled = false;
    const animations = dialog.current?.getAnimations() ?? [];
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (!cancelled) setEntered(true);
    });
    return () => { cancelled = true; };
  }, [active]);
  const interactive = active && entered;
  useEffect(() => {
    if (interactive && consumeKeyboardFocus("chat")) {
      dialog.current?.closest(".chat-page")?.querySelector<HTMLButtonElement>(".tb-backlog")?.focus({preventScroll:true});
    }
  }, [interactive]);
  useScene('welcome', interactive && (intro.data?.phase === 'naming' || intro.data?.phase === 'celebration'));
  // Input and toolbar failures share the lifetime of engine notifications.
  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(null), 3000);
    return () => window.clearTimeout(timer);
  }, [error]);
  useEffect(() => {
    const engine = getChatEngine();
    let revision = 0;
    const showErr = async (e: Error) => {
      const current = ++revision;
      if (e instanceof ServiceError && e.service === "llm") {
        // A saved name and a failed classification need different next steps.
        // The chat stream can fail before the guide's next status poll.
        if (introSnapshot().data?.phase === "naming") await refreshIntro();
        if (current !== revision) return;
        if (introSnapshot().data?.phase === "memory" && !engine.display) return;
        setModelError(true);
      }
      setError(e);
    };
    const h: EngineHandlers = {
      onStatus: (s) => {
        setStatus(s);
        setMicOn(engine.listening);
        if (s === "idle" || s === "listening") setStreamActive(false);
      },
      onAssistantStart: () => {
        revision++;
        setError(previous => previous instanceof ServiceError && previous.service === "llm" ? null : previous);
        setStreamActive(true);
      },
      // 回合结束字幕不清空：末句保持驻留（VN 惯例，完整回复在 backlog）。
      onAssistantDone: () => setStreamActive(false),
      onError: (e) => void showErr(e),
    };
    attachEngine(h);
    // 挂载即同步当前相位与字幕（可能已有回合在跑）。
    setStatus(engine.status);
    setMicOn(engine.listening);
    setStreamActive(engine.status !== "idle");
    return () => {
      revision++;
      detachEngine(h);
    };
  }, []);

  useEffect(() => {
    const engine = getChatEngine();
    engine.setSceneActive(interactive);
    if(interactive&&!introActive)engine.resumeMic();
    return () => {engine.setSceneActive(false);engine.suspendMic();};
  }, [interactive,introActive]);

  const send = (): void => {
    if (!draftOwner.canSend(renderedOwner)) return;
    const text = input.trim();
    if ((!text&&!drafts.items.length)||imageSending||drafts.items.length&&!drafts.ready) return;
    if(drafts.items.length&&!imagesEnabled){setError('vision.disabled');return;}
    setModelError(false);
    // A spoken correction may return a pending image draft synchronously.
    setInput("");
    if(drafts.items.length){
      setImageSending(true);
      const receipt = draftOwner.receipt(ok => {
        setImageSending(false);
        if(ok)drafts.accepted();
        else setInput(current=>current||text);
      });
      getChatEngine().sendText(text,drafts.items.flatMap(item=>item.image?[item.image]:[]),receipt);
    }else getChatEngine().sendText(text);
  };

  const toggleMic = useCallback((): void => {
    const eng = getChatEngine();
    if (eng.microphoneActive) {
      updateGeneral({microphoneEnabled:false});
      eng.stopListening();
      setMicOn(false);
    } else {
      updateGeneral({microphoneEnabled:true});
      setMicOn(true);
      void eng.startListening().then(() => setMicOn(eng.listening));
    }
  }, []);

  useEffect(() => {
    if (!interactive || introActive || attention.focus || desktopWindow.mode !== "pet") return;
    return bindPetInputToggle(() => {
      const typing = getChatEngine().microphoneActive;
      toggleMic();
      if (typing && getState().settings.general.petDialogCollapsed !== false)
        updateGeneral({petDialogCollapsed:false});
      return typing;
    }, () => editor.current?.focus({preventScroll:true}));
  }, [interactive, introActive, attention.focus, desktopWindow.mode, toggleMic]);

  const toggleVoice = (): void => {
    const eng = getChatEngine();
    eng.setMuted(!eng.muted);

  };

  const busy = status === "thinking" || status === "speaking";
  const phoneProvider = phoneSource(attention.activity);
  const phoneBusy = !!phoneProvider;
  const control=async(action:Parameters<typeof controlAttention>[0])=>{
    setControlling(true);
    try {
      if (action === 'stop') getChatEngine().interrupt();
      await controlAttention(action);
      setError(previous => previous === 'attention.controlError' ? null : previous);
    } catch {
      setError('attention.controlError');
    } finally {
      setControlling(false);
    }
  };

  return (
    <div data-channel={showStatus ? (phoneBusy ? "phone" : status) : undefined} className={`chat-page${phoneOpen?' has-phone':''}${desktopWindow.mode==='pet'&&petCollapsed?' pet-dialog-collapsed':''}`} inert={!interactive}>
      {interactive && <FirstMeeting connectionFailed={modelError} />}
      {error && <div role="alert" className="chat-error">{typeof error === "string" ? t(error) : chatErrorText(error, preferences.lang)}</div>}

      <DialogDrawer>
      <div className="dialog-zone" ref={dialog}>
        <DialogBox
          collapsed={collapsed}
          handle={<DialogHandle active={phoneOpen} onClick={() => {
            resumeInput.current = true;
            updateGeneral({phonePresentation: "closed"});
            setPhoneClose(value => value + 1);
          }}/>}
          lang={resolveChatLang(getState().settings.general)}
          name={name}
          subtitleRef={subtitle}
          text={<Subtitle viewport={subtitle} streaming={streamActive} nameSaved={intro.data?.phase === "memory"}/>}
          typing={busy&&streamActive}
          // 状态并进对话框（铭牌右侧），不再是页面左上角的浮标
          status={<>
            {interactive && !introActive && !phoneOpen && desktopWindow.mode !== "pet" &&
              <MemoryBookmark key={leaseId}/>}
            {phoneBusy ? <div className="chat-status chat-phone-status" role="status"><span className="phone-status-icon"><Icon name="phone" size={14}/></span>{t('attention.replying',{platform:platformName(phoneProvider,t)})}</div> : showStatus ? (
              <ActivityLine status={status} label={t(STATUS_LABEL_KEYS[status])}
                visible={interactive && !introActive && !collapsed}/>
            ) : undefined}
            {showStatus && <ReplyLight status={phoneBusy ? "phone" : status}/>}
          </>}
        >
          {drafts.items.length>0&&<div className="image-drafts" inert={collapsed} aria-label={t('vision.draft')}>
            {drafts.items.map(item=><div key={item.key} className={`image-draft${item.error?' has-error':''}`}>
              <img src={item.url} alt={t('vision.image')}/>
              <UiButton variant="bare" type="button" disabled={imageSending} aria-label={t('vision.remove')} onClick={()=>drafts.remove(item.key)}><Icon name="close" size={16}/></UiButton>
              {item.pending?<small>{t('vision.loading')}</small>:item.error?<UiButton variant="bare" className="image-retry" title={t(item.error)} onClick={()=>drafts.retry(item)}>{t('vision.retry')}</UiButton>:item.image?.animated?<small>{t('vision.still')}</small>:null}
            </div>)}
          </div>}
          {drafts.error&&<p className="image-draft-error" role="alert" inert={collapsed}>{t(drafts.error)}</p>}
          <div data-intro="name-input" className="input-row" inert={collapsed}>
            <span className="terminal-input-prompt" aria-hidden="true"><TerminalPrompt/></span>
            <input
              ref={editor}
              value={input}
              placeholder={t("chat.placeholder", { name })}
              onChange={(e) => {if (draftOwner.canSend(renderedOwner)) setInput(e.target.value);}}
              onPaste={e=>{
                if(!draftOwner.canSend(renderedOwner)){e.preventDefault();return;}
                const files=Array.from(e.clipboardData.items).filter(item=>item.kind==='file'&&item.type.startsWith('image/')).flatMap(item=>{const file=item.getAsFile();return file?[file]:[];});
                if(!files.length)return;
                e.preventDefault();
                if(!imagesEnabled){setError('vision.disabled');return;}
                if(imageSending)return;
                drafts.add(files);
                const text=e.clipboardData.getData('text/plain');if(text)setInput(current=>current+text);
              }}
              onKeyDown={(e) => {
                // Restoring a draft moves focus here on keydown. A held
                // Enter or an IME candidate confirmation must not send it.
                if (e.key !== "Enter" || e.repeat || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                e.preventDefault();
                send();
              }}
            />
            {held > 0 && !drafts.items.length && !imageSending && (
              <Button className="held-draft tip" variant="ghost"
                aria-label={restoreDraftLabel} data-tip={restoreDraftLabel}
                onClick={() => {
                  if (!draftOwner.canSend(renderedOwner)) return;
                  setInput(getChatEngine().restoreDraft(input));
                  editor.current?.focus();
                }}>
                <Icon name="edit" size={16}/>
              </Button>
            )}
            <Button
              variant={micOn ? "solid" : "ghost"}
              className={`mic-btn${micOn ? " mic-on" : ""}`}
              onClick={toggleMic}
              aria-label={t("chat.mic")}
              title={t(micOn ? "chat.micTitleOn" : "chat.micTitleOff")}
            >
              <Icon name="mic" />
            </Button>
            <Button
              // Stop and Send share a position. Keep distinct DOM targets so a
              // press started on one cannot activate the other on release.
              key={busy ? "stop" : "send"}
              variant="solid"
              className={`send-btn${busy ? " is-stopping" : ""}`}
              sound={busy ? "tap" : false}
              onClick={event => {
                if (event.detail > 1) {
                  event.preventDefault();
                  return;
                }
                if (busy) {
                  getChatEngine().interrupt();
                  if (event.detail === 0) editor.current?.focus({preventScroll:true});
                } else send();
              }}
              disabled={!busy && (imageSending||(!input.trim()&&!drafts.items.length)||(drafts.items.length>0&&!drafts.ready))}
              aria-label={t(busy ? "chat.stop" : "chat.send")}
              title={t(busy ? "chat.stop" : "chat.send")}
            >
              <Icon name={busy ? "stop" : "send"} />
            </Button>
          </div>
        </DialogBox>
      </div>

      </DialogDrawer>

      <DesktopPetControls active={active} closeUp={closeUp} onFrame={toggleFrame} collapsed={petCollapsed} onDialog={()=>updateGeneral({petDialogCollapsed:!petCollapsed})} micOn={micOn} onMic={toggleMic}
        draftNotice={held>0?restoreDraftLabel:undefined}
        onInterrupt={interactive && busy && !phoneBusy && !introActive ? () => getChatEngine().interrupt() : undefined}/>
      {/* 固定右侧竖轨，与对话框及手机的显隐独立。 */}
      <div className="chat-toolbar">
        <div className="tb-side">
          <Button
            className="tb tb-framing"
            aria-label={t(closeUp ? "performance.fullBody" : "performance.closeUp")}
            onClick={toggleFrame}
          >
            <Icon name={closeUp ? "frameFull" : "frameClose"} />
          </Button>
          <Button className={`tb tb-focus tip${attention.focus?' is-active':''}`} aria-pressed={attention.focus} disabled={controlling} onClick={()=>void control(attention.focus?'focus_off':'focus_on')} aria-label={t('attention.focus')} data-tip={t('attention.focus')} data-tip-detail={t('attention.focusHint')}><Icon name="focus" size={16}/></Button>
          {phoneBusy && <Button className="tb" disabled={controlling} onClick={()=>void control('stop')} aria-label={t('attention.stopPhone')} title={t('attention.stopPhone')}><Icon name="stop" size={15}/></Button>}
          {attention.phonePaused && !attention.focus && <Button className="tb" disabled={controlling} onClick={()=>void control('resume_phone')} title={t('attention.resumePhone')}><Icon name="play" size={16}/></Button>}
          {active&&!introActive&&desktopWindow.mode!=='pet'&&<ExtensionActivities/>}
          {!introActive&&desktopWindow.mode!=='pet'&&<ProactiveResponseToggle/>}
          {!introActive&&<PhoneSurface active={interactive&&desktopWindow.mode!=='pet'} attention={attention} leaseId={leaseId} onVisibilityChange={setPhoneOpen} closeSignal={phoneClose}/>}
          <Button
            className="tb tb-backlog"
            aria-label={t("chat.backlog")}
            title={t("chat.backlog")}
            onClick={event => navigate("backlog", event.detail === 0 ? "keyboard" : undefined)}
          >
            <Icon name="backlog" />
          </Button>
          <Button
            className={`tb${muted || !ttsReady ? " tb-off" : ""}`}
            onClick={toggleVoice}
            disabled={!ttsReady}
            aria-label={muted ? t("chat.voiceOff") : t("chat.voiceOn")}
            title={
              !ttsReady
                ? t("chat.voiceNeedCfg")
                : muted
                  ? t("chat.voiceTitleOff")
                  : t("chat.voiceTitleOn")
            }
          >
            <Icon name={muted ? "voiceOff" : "voice"} />
          </Button>
          <Button
            className="tb"
            data-intro="chat-settings"
            aria-label={t("settings.title")}
            title={t("settings.title")}
            onClick={() => navigate("settings")}
          >
            <Icon name="gear" />
          </Button>
          <Button
            className="tb"
            data-intro="chat-back"
            aria-label={t("common.backTitle")}
            title={t("common.backTitle")}
            onPointerEnter={()=>{const stage=dialog.current?.closest<HTMLElement>('.app-stage');if(stage)void warmCapture(stage);}}
            onFocus={()=>{const stage=dialog.current?.closest<HTMLElement>('.app-stage');if(stage)void warmCapture(stage);}}
            onClick={onHome}
          >
            <Icon name="home" />
          </Button>
        </div>
      </div>
    </div>
  );
}
