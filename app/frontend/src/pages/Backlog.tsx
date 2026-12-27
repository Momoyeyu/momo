// Backlog 回顾子页：视觉小说式历史回放 overlay。
// 读 ChatEngine.history（应用级单例），离开/返回不影响在途回合。
// assistant 条目支持语音重播：按文本+当时情绪 tag 实时走 TTS 合成，
// 不存历史音频；回合进行中（引擎非空闲）禁用。

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  getChatEngine,
  subscribeTranscript,
  transcriptVersion,
} from "../chat/engineInstance";
import {ttsConfigured} from "../lib/asr";
import { getState, speakerName, subscribe } from "../lib/store";
import { consumeKeyboardFocus, navigate } from "../router";
import { useT } from "../i18n";
import { qqBubble } from "../lib/qqMessage";
import Button from "../ui/Button";
import {historyPage} from "../services/lifeClient";
import {meetingIdentity} from "../services/meetingClient";
import {groupTranscript, mergeHistory, storedMessage} from "../chat/transcript";
import type {ChatMessage} from "../lib/types";
import BlankPage from "../art/BlankPage";
import MessageMedia from "../components/MessageMedia";
import PageHeader from "../ui/PageHeader";
import "../styles/backlog.css";

// A short take-up motion on the room's tape deck. The replay request has
// no public audio clock, so the reels never represent elapsed time.
function ArchiveRecorder({replaying}: {replaying: boolean}) {
  const tape = "M3 23C33 22 29 12 54 15S69 22 87 22";
  return <svg className="archive-recorder" viewBox="0 0 220 40" fill="none" aria-hidden="true"
    data-running={replaying || undefined}>
    <g strokeWidth="1.5" strokeDasharray="16 3 2 3 25 2 34" opacity=".75">
      <path stroke="var(--sky-player)" d={tape}/>
      <path stroke="var(--sky-reply)" transform="translate(220 0) scale(-1 1)" d={tape}/>
    </g>
    <path fill="var(--ink-base)" stroke="currentColor" d="M85 5Q85 2 89 2L132 1.5Q135 2 135 5L134.5 37L86 38Z"/>
    <path stroke="currentColor" opacity=".65" d="M86 25.5L134 25"/>
    {[98.5, 121.5].map(x => <g key={x} transform={`translate(${x} 14)`}>
      <g className="archive-reel">
        <circle r="9.5" fill="currentColor"/>
        {[0, 90, 180, 270].map(angle => <path key={angle} fill="var(--ink-base)" transform={`rotate(${angle})`}
          d="M-2 -3Q0 -2 2 -3L3.7 -6.7Q0 -8.6 -3.7 -6.7Z"/>)}
        <circle r="1.7" stroke="var(--ink-base)" strokeWidth="1.2"/>
      </g>
    </g>)}
    <path fill="currentColor" d="M98 29L122 28.5V34H98Z"/>
    <path stroke="var(--ink-base)" d="M101 31.5H119M105 30V33M110 29V33M115 30V33"/>
    <circle className="archive-lamp" cx="128.5" cy="31.5" r="1.8"/>
  </svg>;
}

export default function Backlog({embedded = false, active = true}: {embedded?: boolean; active?: boolean} = {}) {
  const t = useT();
  // 回放期间若有新消息落账/状态变化，刷新列表；store 订阅用于语言/角色名热更。
  const version = useSyncExternalStore(subscribeTranscript, transcriptVersion);
  const {settings} = useSyncExternalStore(subscribe, getState);
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (active && !embedded && consumeKeyboardFocus("backlog")) listRef.current?.focus({preventScroll:true});
  }, [active, embedded]);
  const [replaying, setReplaying] = useState<string | null>(null);
  const [failedReplay, setFailedReplay] = useState<string | null>(null);
  const engine = getChatEngine();
  const [saved, setSaved] = useState<ChatMessage[]>([]);
  const [before, setBefore] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [retry,setRetry] = useState(0);
  const pageRequest = useRef<AbortController | null>(null);
  const preserveScroll = useRef<{height:number; top:number; row:Element | null; y:number} | null>(null);
  const initialized = useRef(false);
  const previousHeight = useRef(0);
  const messages = mergeHistory(saved, engine.history.slice(-100));
  const groups = groupTranscript(messages);
  const name = speakerName();
  const idle = engine.status === "idle";
  // 回放可见反馈：TTS 未配置 / 语音静音时置灰 + tooltip 说明（点了也没声）。
  const voiceReady = ttsConfigured(settings.tts);
  const muted = engine.muted;

  // Fetch at settlement, never on each revealed character. Aborted pages cannot
  // replace newer history, and prepending preserves the reader's scroll anchor.
  const settled = engine.status === "idle";
  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    pageRequest.current = request;
    void historyPage(undefined, request.signal).then(page => {
      if (request.signal.aborted) return;
      setSaved(previous => mergeHistory(previous,page.messages.map(storedMessage)));
      if (!initialized.current) {setBefore(page.nextBefore);setHasMore(page.hasMore);}
      setFailed(false);
    }).catch(() => {if (!request.signal.aborted) setFailed(true);})
      .finally(() => {if (!request.signal.aborted) setLoading(false);});
    return () => request.abort();
  }, [settled,retry]);
  useEffect(() => () => pageRequest.current?.abort(), []);
  useEffect(() => () => {void engine.stopReplay();},[engine]);
  useLayoutEffect(() => {
    const element = listRef.current;
    // A failed first page must leave pagination and its scroll anchor uninitialized.
    if (!element || loading || failed) return;
    if (preserveScroll.current) {
      const anchor = preserveScroll.current;
      element.scrollTop = anchor.top + element.scrollHeight - anchor.height;
      preserveScroll.current = null;
      // Offscreen rows have estimated heights. In WebKit those estimates
      // settle after scrolling, so correct against the actual retained row.
      const {row, y} = anchor;
      if (row && element.contains(row)) {
        const pin = () => {
          const delta = row.getBoundingClientRect().top - y;
          if (Math.abs(delta) >= 1) element.scrollTop += delta;
          previousHeight.current = element.scrollHeight;
        };
        pin();
        const frame = requestAnimationFrame(pin);
        return () => cancelAnimationFrame(frame);
      }
    } else if (!initialized.current) {
      element.scrollTop = element.scrollHeight;
      initialized.current = true;
    }
    // The next status tick must compare against the page just displayed.
    // Its old height can be smaller than the entire prepended batch.
    previousHeight.current = element.scrollHeight;
  }, [saved,loading,failed]);
  // Keep live additions visible only when already following the bottom.
  useLayoutEffect(() => {
    const element = listRef.current;
    if (!element || preserveScroll.current) return;
    if (element.scrollTop + element.clientHeight >= previousHeight.current - 60) element.scrollTop = element.scrollHeight;
    previousHeight.current = element.scrollHeight;
  }, [version]);
  const earlier = async () => {
    if (loading || before == null) return;
    setLoading(true);setFailed(false);
    const request = new AbortController();pageRequest.current?.abort();pageRequest.current = request;
    try {
      const page = await historyPage(before, request.signal);
      if (request.signal.aborted) return;
      const element = listRef.current;
      if (element) {
        const row = element.querySelector(".bl-item");
        preserveScroll.current = {height:element.scrollHeight, top:element.scrollTop, row, y:row?.getBoundingClientRect().top ?? 0};
      }
      setSaved(previous => mergeHistory(previous,page.messages.map(storedMessage)));
      setBefore(page.nextBefore);setHasMore(page.hasMore);
    } catch {if (!request.signal.aborted) setFailed(true);}
    finally {if (!request.signal.aborted) setLoading(false);}
  };

  const replay = (message: ChatMessage): void => {
    if (!idle || replaying !== null) return;
    setFailedReplay(null);
    setReplaying(message.id);
    void engine.replayMessage(message)
      .catch(() => setFailedReplay(message.id))
      .finally(() => setReplaying(null));
  };

  return (
    <div className="backlog-page">
      <div className="backlog-panel">
        {!embedded && <PageHeader
          className="backlog-head"
          title={t("backlog.title")}
          actions={<>
            <ArchiveRecorder replaying={replaying !== null}/>
            <Button variant="ghost" onClick={event => navigate("chat", event.detail === 0 ? "keyboard" : undefined)}>
              {t("common.backChat")}
            </Button>
          </>}
        />}

        <div className="backlog-list" ref={listRef} role="region" tabIndex={0} aria-label={t("backlog.title")}>
          {(hasMore || failed) && <div className="backlog-earlier"><Button size="sm" variant="ghost" disabled={loading} onClick={() => before == null ? setRetry(value=>value+1) : void earlier()}>{t(loading ? "backlog.loading" : failed ? "meeting.retry" : "backlog.earlier")}</Button></div>}
          {failed && <p role="alert" className="muted">{t("backlog.loadFailed")}</p>}
          {!messages.length && !loading && !failed && (
            <div className="backlog-empty">
              <BlankPage kind="archive" title={t("backlog.empty")}>{t("backlog.firstHint")}</BlankPage>
            </div>
          )}
          {groups.map(group => {
            const m = group.messages[0]!;
            const playing = replaying === m.id;
            const groupChat=m.peerId?.startsWith('group:');
            const qqSpeaker=m.speakerName||(m.role==='assistant'?t('phone.self'):!groupChat&&m.conversationName||t('phone.contact'));
            const replayHint = !voiceReady ? t("backlog.replayNeedTts")
              : settings.general.voiceVolume === 0 ? t("settings.voiceSampleMuted")
              : muted ? t("backlog.replayMuted")
              : !meetingIdentity() ? t("backlog.replayNeedBoot")
              : !m.runId || !m.eventId ? t("backlog.replayNeedRecord") : undefined;
            return <div key={group.id} className={`bl-item ${m.role}`} data-run-id={m.runId}
              data-replaying={playing || undefined}>
              <div className="bl-name">
                {m.source==='qq'?<span title={m.senderId||m.peerId}>{qqSpeaker} · {groupChat?(m.conversationName||t('phone.group')):'QQ'}</span>:m.role==='user'?t('chat.you'):name}
                <small className="muted">{m.source==='meeting'?t('config.dialogue'):!m.source?t('phone.unknown'):m.source==='qq'?'':m.source}</small>
                {m.role === "assistant" && m.source!=="qq" && (
                  <Button
                    className="bl-replay"
                    aria-busy={playing}
                    aria-disabled={playing || undefined}
                    aria-label={t("backlog.replay")}
                    disabled={!idle || (replaying !== null && !playing) || !!replayHint}
                    aria-description={replayHint}
                    data-tip={replayHint}
                    onClick={() => replay(m)}
                  >
                    <span className="bl-replay-label"><span aria-hidden="true">♪</span>{t("backlog.replay")}</span>
                    {playing && <span aria-hidden="true">…</span>}
                  </Button>
                )}
                {failedReplay === m.id && (
                  <small role="alert" className="backlog-replay-error">{t("backlog.replayUnavailable")}</small>
                )}
              </div>
              <MessageMedia voices={group.messages.flatMap(message=>message.voices??[])} images={group.messages.flatMap(message=>message.images??[])}/><div className="bl-text">{group.messages.map(message => message.source === "qq" ? qqBubble(message, t) : message.text).join("")}</div>
            </div>;
          })}
        </div>
      </div>
    </div>
  );
}
