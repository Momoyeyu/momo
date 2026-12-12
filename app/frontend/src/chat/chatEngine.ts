import {musicDirector} from '../audio/director';
// 回合协调器：文字/语音输入 → backend SSE（/api/chat，ReAct 在 backend）
// → 情绪解析 + 句切 → TTS 流式播放 → 口型/表情驱动；
// 打断（SpeechStarted / stop）= 停播放 + abort SSE/TTS。
// 设置每次回合开始从 store 现读——setting 页改动无需重启即生效。

import {meetingIdentity,acknowledgePresentation,acquireReplay} from "../services/meetingClient";
import { createAsr } from "../services/asrClient";
import { ttsConfigured } from "../lib/asr";
import type { AsrEngine } from "../services/asrClient";
import { MicStreamer } from "../audio/capture";
import { TtsPlayer } from "../audio/player";
import { getStage } from "../live2d/stage";
import type { Live2DStage } from "../live2d/stage";
import { ServiceError } from "../lib/errors";
import { beginChatSettings, getAvatarId, getSettings, updateGeneral, newId, subscribe } from "../lib/store";
import type {
  ImageRef,
  ChatMessage,
  ChatStatus,
  StoredMessage,
} from "../lib/types";
import { resolveChatLang } from "../i18n";
import { cancelWarmup } from "../services/ttsWarmup";
import { streamSpeech } from "../services/ttsClient";
import { chat, acknowledgeDisplay, interrupt as sendInterrupt } from "../services/chatClient";
import type { PerformanceCue, PresentationSnapshot } from "../live2d/performanceTypes";
import { dueCues } from "./cueScheduler";
import { meetingGeneration } from "../services/onboardingClient";
import {lastLocalAssistant,storedMessage} from "./transcript";
import type {SentenceIdentity} from "../services/chatClient";
import { charsPerSec, dwellMs, sentencePauseMs } from "./pacing";

interface ChatEngineEvents {
  onStatus(s: ChatStatus): void;
  /** 一条完整 user 消息落账（打字发送或 ASR final 转写）。 */
  onUserMessage(m: ChatMessage): void;
  /** assistant 回复开始。 */
  onAssistantStart(id: string): void;
  /** 当前句上屏文本（整串替换语义；仅变化时推）。 */
  onDisplay(text: string): void;
  /** 一句话已落账并进入转写（流式期间 backlog 就能看到）。 */
  onSentence(m: ChatMessage): void;
  onAssistantDone(m: ChatMessage): void;
  onError(e: Error): void;
}

type Phase = "idle" | "thinking" | "speaking";

/** 一句的 TTS 合成项：合成可并发，块先攒本地，轮到该句展示时才供 player。 */
interface TtsItem {
  controller: AbortController;
  chunks: Uint8Array[];
  pushed: number;
  /** streamSpeech 流结束（成败都算——失败句直接跳过不占位）。 */
  done: boolean;
}

/** 展示队列项：一句话 + 它的 TTS（无语音/静音时 tts=null，走驻留计时）
 *  + 句内待触发指令（展示游标越过其偏移才派发）。 */
interface SentItem {
  message: ChatMessage | null;
  text: string;
  start: number;
  offsets: number[];
  tts: TtsItem | null;
  /** 本句附着的表情/动作指令，按到达顺序。 */
  cues: PerformanceCue[];
  /** 已触发游标：cues[0..cueIdx) 已派发。 */
  cueIdx: number;
}

/** 逐字播放状态机：句为最小播放单元。 */
interface DisplayState {
  /** 当前展示句下标；== sentences.length 时展示「生产中的尾部」。 */
  idx: number;
  /** 当前句已上屏字符数（浮点累加，取整渲染）。 */
  reveal: number;
  /** 当前句上屏完成时刻（无 TTS 驻留计时起点；未完成为 0）。 */
  doneAt: number;
  /** 句间停顿截止时刻（上次切句后）。 */
  pausedUntil: number;
  /** 最近一次推给 UI 的字幕（去重避免无效渲染）。 */
  emitted: string;
}

interface Turn {
  screenGeneration?:number | {game:number};
  /** Game decisions outlive their view; unseen commentary is retired, never replayed. */
  silentGame: boolean;
  images?: ImageRef[];
  imageResult?: (ok:boolean)=>void;
  presentation: PresentationSnapshot | null;
  id: string;
  abort: AbortController;
  interruptionDone?: Promise<void>;
  /** 只杀 TTS 合成不杀 LLM：静音时 abort 在途 speech 请求并跳过新句子。 */
  audioAbort: AbortController;
  firstAudio?: Promise<void>;
  userText: string;
  userMessageId: string;
  userMessage: ChatMessage | null;
  runId: string | null;
  owner: ReturnType<typeof meetingIdentity>;
  ackText: string;
  ackSentText: string;
  ackRunning: boolean;
  ackAt: number;
  ackQueue: Promise<void>;
  presentationToken:string|null;
  presentationSuspended:boolean;
  queuedStopToken:string|null;
  presentationQueue:Promise<void>;
  opening: boolean;
  generation: number | null;
  /** assistant 已产出全文（打断按此落账）。 */
  text: string;
  llmDone: boolean;
  finished: boolean;
  /** 是否真有音频推给 player（决定收尾要不要等 drain）。 */
  pushedAudio: boolean;
  /** TTS 不可用/失败每回合只上报一次 onError。 */
  ttsErrorReported: boolean;
  sentences: SentItem[];
  /** TTS 供块游标：只允许供到当前展示句。 */
  pushIndex: number;
  inflight: number;
  disp: DisplayState;
  /** Index of the last sentence with a visible transcript entry. */
  publishedThrough: number;
  firstFrame?: number;
  /** 播放 tick（setInterval id；构造期占位 0）。 */
  timer: ReturnType<typeof setInterval> | number;
}
interface Replay {
  runId:string;token:string;generation:number;text:string;
  owner:{clientId:string;leaseId:string};
  abort:AbortController;
  releaseDrain:(()=>void)|null;
  finalizing:Promise<void>|null;
}

const INTERRUPT_DEBOUNCE_MS = 300;
const DISPLAY_TICK_MS = 40;

// ACT offsets and pacing count code points. JS slicing uses UTF-16 positions.
function characterOffsets(text: string): number[] {
  const offsets = [0];
  for (const character of text) offsets.push(offsets[offsets.length - 1] + character.length);
  return offsets;
}

function visibleLength(item: SentItem, reveal: number): number {
  return item.offsets[Math.floor(reveal)] ?? item.text.length;
}

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

export class ChatEngine {
  private readonly events: ChatEngineEvents;
  private readonly player = new TtsPlayer();

  private phase: Phase = "idle";
  private reported: ChatStatus = "idle";
  private turn: Turn | null = null;

  private mic: MicStreamer | null = null;
  private asr: AsrEngine | null = null;
  private micOn = false;
  private micStarting = false;
  private micAttempt = 0;
  /** 离开 chat 页的挂起标记；micIntended 记录挂起前用户开着麦（回来恢复）。 */
  private micSuspended = false;
  private micIntended = false;

  private lastInterruptAt = 0;
  /** 发送串行链：打断回传完成前不放行新回合请求（G2——两个 POST 并发无序时，
   *  backend 可能先收新消息再收截断，把新回合落账作废）。 */
  private sendQueue: Promise<void> = Promise.resolve();
  private disposed = false;
  private openingScheduled = false;
  private voiceMuted = getSettings().general.voiceMuted===true;
  private unsubVolume: (() => void) | null = null;
  /** 最近一次上屏字幕（Chat 页中途挂载时同步用）。 */
  private lastDisplay = "";
  private sceneActive=true;
  private presentationPaused=false;
  private presentationPausedAt=0;
  private presentationRetry:ReturnType<typeof setTimeout>|null=null;
  private replay:Replay|null=null;
  private replayVersion=0;
  private readonly visibilityChanged=()=>{this.applyPresentationVisibility();if(document.visibilityState==='hidden')void this.stopReplay();};

  constructor(ev: ChatEngineEvents) {
    this.events = ev;
    if(typeof document!=="undefined")document.addEventListener("visibilitychange",this.visibilityChanged);
    this.applyPresentationVisibility();
    this.applyVolume();
    this.unsubVolume = subscribe(() => { this.setMuted(getSettings().general.voiceMuted===true); this.applyVolume(); });
    this.player.onMouthOpen = (v) =>
      this.tryStage((s) => s.setMouthOpen(v, this.player.playing));
    this.player.onUnavailable = () => {
      if(this.replay)void this.stopReplay();
      const t = this.turn;
      if (!t) return;
      t.audioAbort.abort();
      for (const item of t.sentences) item.tts = null;
      this.safe(() => this.player.stop());
      this.flushTts(t);
      this.maybeFinish(t);
    };
    this.player.onDrain = () => {
      this.replay?.releaseDrain?.();
      const t = this.turn;
      if (t) this.maybeFinish(t);
    };
  }

  /** 对外上报的单维状态：回合中 thinking/speaking 优先于 listening。 */
  get status(): ChatStatus {
    if (this.phase !== "idle") return this.phase;
    return this.micOn ? "listening" : "idle";
  }

  /** The full reply is visible even if the player is still speaking. */
  get replyTextShown(): boolean {
    const turn = this.turn;
    if (!turn) return true;
    const last = turn.sentences.length - 1;
    return turn.llmDone && last >= 0 && (turn.disp.idx > last ||
      (turn.disp.idx === last && turn.disp.emitted === turn.sentences[last].text));
  }

  get listening(): boolean {
    return this.micOn;
  }

  /** Pending activation counts as on for the toggle, so a second click cancels it. */
  get microphoneActive(): boolean {
    return this.micOn || this.micStarting;
  }

  /** 语音输出静音开关（工具栏与设置共享持久化偏好）。 */
  get muted(): boolean {
    return this.voiceMuted;
  }

  /** 当前应显示的字幕（当前句上屏文本；无回合时为最近一次）。 */
  get display(): string {
    return this.lastDisplay;
  }

  setMuted(m: boolean): void {
    if (this.voiceMuted === m) return;
    this.voiceMuted = m;
    if(getSettings().general.voiceMuted!==m)updateGeneral({voiceMuted:m});
    this.applyVolume();
    if (m) {
      this.turn?.audioAbort.abort();
      this.safe(() => this.player.stop());
    } else if (this.turn && this.turn.audioAbort.signal.aborted) {
      this.turn.audioAbort = new AbortController();
    }
  }

  /**
   * backlog 语音重播：空闲时把一条 assistant 消息重新合成播放
   * （口型随播放驱动，不进历史、不占回合）。回合进行中调用为空操作。
   */
  async replayMessage(m: ChatMessage): Promise<void> {
    if (
      this.disposed ||
      this.phase !== "idle" ||
      m.role !== "assistant" ||
      !m.text.trim() || !m.runId || !m.eventId || this.replay
    ) {
      return;
    }
    const cfg = getSettings();
    if (!ttsConfigured(cfg.tts)) return;
    const owner=meetingIdentity();
    if(!owner)return;
    const version=++this.replayVersion;
    const permit=await acquireReplay(m.runId,m.eventId);
    if(this.disposed||version!==this.replayVersion||this.phase!=='idle'){
      await acknowledgePresentation(permit.runId,permit.token,permit.generation,'stopped','',owner).catch(()=>undefined);
      return;
    }
    const replay:Replay={...permit,owner,abort:new AbortController(),releaseDrain:null,finalizing:null};
    this.replay=replay;
    this.safe(() => {this.player.stop();this.player.setPaused(false);});
    try{
      await streamSpeech(permit.text,{
        lang:resolveChatLang(cfg.general),signal:replay.abort.signal,
        onSampleRate:hz=>this.safe(()=>this.player.setSampleRate(hz)),
        onChunk:pcm=>{if(this.replay===replay)this.safe(()=>this.player.push(pcm));},
      });
      if(this.replay!==replay)return;
      if(this.playerPlaying())await new Promise<void>(resolve=>{replay.releaseDrain=resolve;if(!this.playerPlaying())resolve();});
      if(this.replay===replay){
        // Keep departure and a concurrent stop behind this terminal ACK. If it
        // fails, release the permit as stopped before allowing another action.
        replay.finalizing=acknowledgePresentation(replay.runId,replay.token,replay.generation,'completed',replay.text,replay.owner)
          .catch(async error=>{
            await acknowledgePresentation(replay.runId,replay.token,replay.generation,'stopped','',replay.owner).catch(()=>undefined);
            throw error;
          });
        try{await replay.finalizing;}finally{if(this.replay===replay)this.replay=null;}
      }
    }catch(error){
      await this.stopReplay();
      throw error;
    }
  }

  async stopReplay():Promise<void>{
    this.replayVersion++;
    const replay=this.replay;
    if(!replay)return;
    if(replay.finalizing){await replay.finalizing.catch(()=>undefined);return;}
    this.replay=null;
    replay.abort.abort();
    replay.releaseDrain?.();
    this.safe(()=>this.player.stop());
    await acknowledgePresentation(replay.runId,replay.token,replay.generation,'stopped','',replay.owner).catch(()=>undefined);
  }

  /** 已落账对话历史（system prompt 组装用）。 */
  readonly history: ChatMessage[] = [];

  /**
   * 启动恢复：用最近记录恢复内存转写（backlog/字幕显示它）。
   * 在途回合先打断（其部分落账随旧转写一起被覆盖）；字幕 = 最后一条
   * 本地 assistant 的末句，无则空；渠道记录仍完整保留。
   * 调用方负责 bumpTranscript 通知订阅者。
   */
  loadHistory(messages: StoredMessage[]): void {
    this.tryStage((st) => st.cancelPerformance());
    if (this.turn) this.interruptNow(false);
    this.safe(() => this.player.stop());
    this.history.length = 0;
    for (const m of messages) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      this.history.push({
        ...storedMessage(m),
      });
    }
    const last = lastLocalAssistant(this.history);
    // 落库已是句级（一句一行），末条即最后一句，无需再切
    this.lastDisplay = last ? last.text : "";
    this.events.onDisplay(this.lastDisplay);
  }

  /** 发送一条用户文本并跑一回合（thinking→speaking→idle）。
   *  走串行队列：在途回合先等打断回传落地，再发新回合请求。 */
  sendText(text: string, images: ImageRef[] = [], imageResult?: (ok:boolean)=>void): void {
    if (this.disposed) return;
    const trimmed = text.trim();
    if (!trimmed && !images.length) return;
    // catch 保底：单次发送异常不毒化队列（否则后续发送全部静默丢失）。
    this.sendQueue = this.sendQueue.then(
      () => this.doSend(trimmed, false, images, imageResult).catch(() => {imageResult?.(false);}),
    );
  }

  /** A screen reaction uses the same display/voice path, without a player message. */
  sendScreenReaction(generation:number):void {
    if(this.disposed||this.phase!=="idle"||this.turn||!meetingIdentity()||this.presentationPaused)return;
    this.sendQueue=this.sendQueue.then(async()=>{
      if(this.phase!=="idle"||this.turn||this.presentationPaused)return;
      await this.doSend("",false,[],undefined,generation);
    }).catch(()=>{});
  }

  /** Gameplay events reuse the same serialized inference/display pipeline. */
  sendGameDecision(generation:number):void {
    if(this.disposed||this.phase!=="idle"||this.turn||!meetingIdentity())return;
    this.sendQueue=this.sendQueue.then(async()=>{
      if(this.phase!=="idle"||this.turn)return;
      await this.doSend("",false,[],undefined,{game:generation});
    }).catch(()=>{});
  }

  /** First meeting uses normal pacing / TTS / ACT, without a fictitious user. */
  beginFirstMeeting(): void {
    if (this.disposed || this.openingScheduled || this.phase !== "idle") return;
    this.openingScheduled = true;
    this.sendQueue = this.sendQueue.then(() => this.doSend("", true)).catch(() => {});
  }

  private async doSend(trimmed: string, opening = false, images: ImageRef[] = [], imageResult?: (ok:boolean)=>void, screenGeneration?:number | {game:number}): Promise<void> {
    if (this.disposed) return;
    await this.stopReplay();
    // 新输入隐式打断在途回合（绕过防抖，保证打断一定生效）；
    // await 回传完成：backend 先修正尾对再收新消息，保证消息不乱序。
    if (this.phase !== "idle" || this.turn) await this.interruptNow(true);
    if (this.disposed) return;

    const cfg = getSettings();
    if (!cfg.llm.url) {
      imageResult?.(false);
      this.events.onError(new ServiceError("llm", "unconfigured"));
      return;
    }

    // 停掉可能在播的 backlog 重播音频，避免叠在新回合的 TTS 上。
    this.safe(() => this.player.stop());

    const userMsg: ChatMessage = {
      id: newId("m"),
      role: "user",
      text: trimmed,
      ...(images.length ? {images} : {}),
      at: new Date().toISOString(),
    };

    const turn: Turn = {
      images, imageResult, screenGeneration,
      silentGame:typeof screenGeneration==='object'&&this.presentationPaused,
      presentation: null,
      id: newId("m"),
      abort: new AbortController(),
      audioAbort: new AbortController(),
      userText: trimmed,
      userMessageId: opening || screenGeneration!==undefined ? "" : userMsg.id,
      userMessage: opening || screenGeneration!==undefined ? null : userMsg,
      runId: null,
      owner: meetingIdentity(),
      ackText: "",
      ackSentText: "",
      ackRunning: false,
      ackAt: 0,
      ackQueue: Promise.resolve(),
      presentationToken:null,presentationSuspended:false,queuedStopToken:null,presentationQueue:Promise.resolve(),
      opening,
      generation: meetingGeneration(),
      text: "",
      llmDone: false,
      finished: false,
      pushedAudio: false,
      ttsErrorReported: false,
      sentences: [],
      pushIndex: 0,
      inflight: 0,
      disp: { idx: 0, reveal: 0, doneAt: 0, pausedUntil: 0, emitted: "" },
      publishedThrough: -1,
      timer: 0,
    };
    this.turn = turn;
    this.tryStage((st) => { st.beginPerformance(turn.id); turn.presentation = st.getPresentation(); });
    if(screenGeneration===undefined)this.lastDisplay = "";
    turn.timer = setInterval(() => this.displayTick(turn), DISPLAY_TICK_MS);
    if(screenGeneration===undefined){this.events.onAssistantStart(turn.id);this.setPhase("thinking");}
    void this.runTurn(turn, trimmed);
  }

  /** 开启麦克风 → ASR 流；SpeechStarted 在 speaking 时触发 barge-in。幂等。 */
  async startListening(): Promise<void> {
    if (this.disposed || this.micOn || this.micStarting) return;
    this.micIntended = true;
    this.micStarting = true;
    const attempt = ++this.micAttempt;
    const mic = new MicStreamer();
    const asr = createAsr({
      onSpeechStarted: () => {
        if (this.phase !== "idle") this.interrupt();
      },
      onTranscript: (t: string) => {
        if (t.trim()) this.sendText(t);
      },
      onError: (e) => this.events.onError(toError(e)),
      onClose: (_code: number) => {
        // 服务端断连：若我们认为还在听，收尾回到非监听态。
        if (this.asr === asr) {
          // Invalidate pending permission/start too; a late grant must not record.
          this.stopListening();
        }
      },
    });
    // Store pending resources too: stop/navigation must cancel a connecting socket.
    this.mic = mic;
    this.asr = asr;
    const current = (): boolean => !this.disposed && attempt === this.micAttempt && this.micIntended;
    try {
      // 连接就绪后再开采集，避免开头几帧静默丢弃。
      await asr.connect();
      if (!current()) return;
      await mic.start((pcm) => asr.send(pcm), {
        onError: (e) => this.events.onError(toError(e)),
      });
      if (!current()) return;
      this.micOn = true;
      this.emitStatus();
    } catch (e) {
      this.safe(() => mic.cancel());
      this.safe(() => asr.close());
      if (current()) this.events.onError(toError(e));
    } finally {
      if (!current() || !this.micOn) {
        this.safe(() => mic.cancel());
        this.safe(() => asr.close());
        if (this.asr === asr) { this.asr = null; this.mic = null; }
        if (attempt === this.micAttempt) this.micIntended = false;
      }
      if (attempt === this.micAttempt) this.micStarting = false;
    }
  }

  /** 离开 chat 页：停麦停 ASR（记住意向，回来恢复）。幂等。 */
  suspendMic(): void {
    if (this.micSuspended) return;
    this.micSuspended = true;
    // stopListening 会无条件清意向，先记下挂起前是否开着再停。
    const intended = this.micOn || this.micStarting || this.micIntended;
    this.stopListening();
    this.micIntended = intended;
  }

  /** 回到 chat 页时恢复之前明确开启的麦克风。 */
  resumeMic(): void {
    if (!this.micSuspended && !getSettings().general.microphoneEnabled) return;
    this.micSuspended = false;
    const cfg = getSettings();
    if (this.micIntended || cfg.general.microphoneEnabled) {
      void this.startListening();
    }
  }

  /** 关麦（释放 ASR 连接与采集）。无条件清意向——
   *  挂起态由 suspendMic 自己先存意向再调本函数。 */
  stopListening(): void {
    this.micAttempt++;
    this.micStarting = false;
    this.micIntended = false;
    this.micOn = false;
    const mic = this.mic;
    const asr = this.asr;
    this.mic = null;
    this.asr = null;
    if (mic) this.safe(() => mic.cancel());
    if (asr) this.safe(() => asr.close());
    this.emitStatus();
  }

  /** 打断：停播放、abort 在途 LLM/TTS、当前 assistant 消息按已展示部分落账，
   *  并回传 backend 截断持久化（两侧一致）。persist=false 用于启动恢复等
   *  无需回传的场景（live 即将被整体覆盖）。
   *  300ms 防抖——重复触发（SpeechStarted + 手动停止）忽略。
   *  回传 promise 挂进发送队列：紧随其后的 sendText 等它落地再发新回合。 */
  interrupt(): void {
    if (!this.turn) {
      this.safe(() => this.player.stop());
      this.tryStage((st) => st.cancelPerformance());
      return;
    }
    const now = Date.now();
    if (now - this.lastInterruptAt < INTERRUPT_DEBOUNCE_MS) return;
    this.lastInterruptAt = now;
    const done = this.interruptNow(true);
    this.sendQueue = this.sendQueue.then(() => done);
  }

  setSceneActive(active:boolean):void {
    if (!active && this.turn && this.replyTextShown) {
      this.turn.audioAbort.abort();
      for (const item of this.turn.sentences) item.tts = null;
      this.safe(() => this.player.stop());
    }
    this.sceneActive=active;this.applyPresentationVisibility();
  }

  private applyPresentationVisibility():void {
    const paused=!this.sceneActive||typeof document!=="undefined"&&document.visibilityState==="hidden";
    const turn=this.turn;
    if(turn && typeof turn.screenGeneration==='object' && (paused||turn.silentGame)){
      this.silenceGame(turn);
      this.setPresentationPaused(paused);
      this.maybeFinish(turn);
      return;
    }
    if(paused && turn && turn.presentationToken && turn.queuedStopToken!==turn.presentationToken){
      // Stop audio/cues before releasing the brain's presentation ownership.
      this.safe(()=>this.player.setPaused(true));
      this.tryStage(stage=>stage.cancelPerformance());
      turn.presentationSuspended=true;
      // SSE can deliver another sentence while this page is hidden. Capture the
      // capability now: a later token must never rewrite an already queued ACK.
      const capability={runId:turn.runId,token:turn.presentationToken,generation:turn.generation,owner:turn.owner};
      turn.queuedStopToken=capability.token;
      turn.presentationQueue=turn.presentationQueue.then(()=>this.acknowledgeSeen(turn,true)).then(()=>this.presentationAck(turn,'stopped',capability)).catch(error=>{
        if(this.disposed||this.turn!==turn)return;
        this.events.onError(toError(error));
        if(turn.queuedStopToken===capability.token){
          turn.queuedStopToken=null;
          setTimeout(()=>{if(this.turn===turn)this.applyPresentationVisibility();},350);
        }
      });
    }else if(!paused && turn?.presentationSuspended){
      this.resumePresentation(turn);return;
    }
    this.setPresentationPaused(paused);
  }

  private setPresentationPaused(paused:boolean):void {
    if(paused===this.presentationPaused)return;
    const now=Date.now();
    if(paused)this.presentationPausedAt=now;
    else if(this.turn){
      const elapsed=now-this.presentationPausedAt;
      if(this.turn.disp.doneAt)this.turn.disp.doneAt+=elapsed;
      if(this.turn.disp.pausedUntil)this.turn.disp.pausedUntil+=elapsed;
    }
    this.presentationPaused=paused;
    this.safe(()=>this.player.setPaused(paused));
  }

  private resumePresentation(turn:Turn):void {
    if(this.presentationRetry)return;
    // The old capability must reacquire the single brain before buffered speech.
    this.presentationRetry=setTimeout(()=>{
      this.presentationRetry=null;
      void turn.presentationQueue.then(async()=>{
        if(this.turn!==turn || !this.sceneActive || typeof document!=='undefined'&&document.visibilityState==='hidden')return;
        try{
          await this.presentationAck(turn,'resume');
          if(this.turn!==turn)return;
          turn.presentationSuspended=false;
          turn.queuedStopToken=null;
          this.tryStage(stage=>stage.beginPerformance(turn.id));
          this.setPresentationPaused(false);
        }catch{
          if(this.turn===turn && this.sceneActive)this.resumePresentation(turn);
        }
      });
    },350);
  }

  private presentationAck(turn:Turn,outcome:'completed'|'stopped'|'resume'|'discarded',capability={runId:turn.runId,token:turn.presentationToken,generation:turn.generation,owner:turn.owner}):Promise<void> {
    if(!capability.runId||!capability.token||capability.generation==null)return Promise.resolve();
    return acknowledgePresentation(capability.runId,capability.token,capability.generation,outcome,this.seenText(turn),capability.owner);
  }

  /** Explicit meeting exit flushes observed text before the lease is revoked. */
  finishMeeting(): Promise<void> {
    const replayStopped=this.stopReplay();
    const done=this.turn?this.interruptNow(true):Promise.resolve();
    if(!this.turn)this.safe(()=>this.player.stop());
    this.sendQueue=this.sendQueue.then(()=>Promise.all([done,replayStopped]).then(()=>undefined));
    this.suspendMic();
    return this.sendQueue;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    void this.stopReplay();
    if(this.presentationRetry)clearTimeout(this.presentationRetry);
    this.unsubVolume?.();
    if(typeof document!=="undefined")document.removeEventListener("visibilitychange",this.visibilityChanged);
    this.interruptNow(false);
    this.stopListening();
    this.safe(() => this.player.dispose());
  }

  // ---------- 内部 ----------

  /** 用户实际看到的文本：已播完句全文 + 当前展示位的已显露字符。 */
  private seenText(turn: Turn): string {
    const active = turn.sentences[turn.disp.idx];
    return active ? turn.text.slice(0, active.start + visibleLength(active, turn.disp.reveal)) : turn.text;
  }

  /**
   * 打断执行体：本地立即停（播放/生成/展示），返回回传完成的 Promise
   * 供调用方排序「打断 → 新回合」。persist=false 时立即 resolve。
   */
  private interruptNow(persist: boolean): Promise<void> {
    const turn = this.turn;
    if (!turn) {
      this.safe(() => this.player.stop());
      return Promise.resolve();
    }
    turn.finished = true;
    turn.imageResult?.(false);turn.imageResult=undefined;
    turn.abort.abort();
    if (turn.firstFrame !== undefined) cancelAnimationFrame(turn.firstFrame);
    clearInterval(turn.timer);
    turn.inflight = 0;
    this.safe(() => this.player.stop());
    this.turn = null;
    // 落账以「用户实际看到的文本」为准：backlog / 下回合上下文
    // 与回传 backend 的截断值一致（assistant 可空，空则本地也不落账）。
    const seen = this.seenText(turn);
    this.publishSeen(turn);
    const done = persist
      ? this.acknowledgeSeen(turn,true).then(()=>turn.presentationSuspended?undefined:this.presentationAck(turn,'stopped')).catch(()=>undefined).then(() => turn.runId
          ? sendInterrupt(turn.userText,seen,turn.generation ?? undefined,turn.runId,turn.owner)
          : turn.generation == null ? sendInterrupt(turn.userText,seen) : sendInterrupt(turn.userText,seen,turn.generation))
      : Promise.resolve();
    turn.interruptionDone = done;
    // Keep each durable event's identity. Backlog may group by runId for display,
    // but collapsing rows here would duplicate them when the ledger page arrives.
    if (seen) {
      const sentenceIds=new Set(turn.sentences.flatMap(item=>item.message?[item.message.id]:[]));
      const last=[...this.history].reverse().find(message=>sentenceIds.has(message.id));
      if (last) this.events.onAssistantDone(last);
    }
    // 表情是回合内状态：回合中止/结束统一复位。
    this.tryStage((st) => st.cancelPerformance());
    this.setPhase("idle");
    return done;
  }

  private async runTurn(turn: Turn, userText: string): Promise<void> {
    let settings: Awaited<ReturnType<typeof beginChatSettings>> | undefined;
    let requestStarted = false;
    let done = false;
    try {
      if (!turn.opening && turn.screenGeneration === undefined) settings = await beginChatSettings();
      if (this.turn !== turn) return;
      requestStarted = true;
      for await (const ev of chat(userText, turn.abort.signal, turn.presentation, turn.opening, turn.id, turn.images?.map(image=>image.id),turn.screenGeneration)) {
        if (ev.t === "settings_changed") {
          // A committed setting still applies if the user interrupted speech while the receipt arrived.
          if (settings) {
            const avatar = getAvatarId();
            await settings.apply(ev);
            if (avatar !== getAvatarId()) this.tryStage(stage => { void stage.loadAvatar().catch(() => {}); });
          }
          continue;
        }
        if (this.turn !== turn) return; // 已被打断
        if (ev.t === "sentence") {
          if (turn.screenGeneration !== undefined && !turn.silentGame && !turn.text && ev.text.trim()) {
            this.lastDisplay = "";
            this.events.onAssistantStart(turn.id);
            this.setPhase("thinking");
          }
          if(ev.text.trim()){turn.imageResult?.(true);turn.imageResult=undefined;}
          if (ev.generation != null) turn.generation = ev.generation;
          if(ev.presentationToken)turn.presentationToken=ev.presentationToken;
          if (ev.runId) {
            turn.runId = ev.runId;
            if (turn.userMessage) {
              turn.userMessage.runId=ev.runId;turn.userMessage.source="meeting";
              if (ev.userEventId) {turn.userMessage.id=ev.userEventId;turn.userMessage.eventId=ev.userEventId;turn.userMessageId=ev.userEventId;}
              if (ev.userSeq != null) turn.userMessage.seq=ev.userSeq;
            }
          }
          this.pushSentence(turn, ev.text, ev.cues, ev);
          if(this.presentationPaused)this.applyPresentationVisibility();
        } else if(ev.t==='done') {
          done = true;
          if(ev.suppressed&&typeof turn.screenGeneration==='object')this.silenceGame(turn);
          if(ev.generation!=null)turn.generation=ev.generation;
          if(ev.runId)turn.runId=ev.runId;
          if(ev.presentationToken)turn.presentationToken=ev.presentationToken;
          if(this.presentationPaused)this.applyPresentationVisibility();
        } else if (ev.t === "error") {
          throw new ServiceError("llm", "http", 0, ev.message);
        }
      }
    } catch (err) {
      if (this.turn === turn) {turn.imageResult?.(false);turn.imageResult=undefined;this.events.onError(toError(err));}
    } finally {
      if (settings) {
        try {
          if (requestStarted && (!done || turn.abort.signal.aborted)) {
            await turn.interruptionDone?.catch(() => {});
            const avatar = getAvatarId();
            await settings.reconcile();
            if (avatar !== getAvatarId()) this.tryStage(stage => { void stage.loadAvatar().catch(() => {}); });
          }
        } finally {
          settings.close();
        }
      }
    }
    if (this.turn !== turn) return; // 已被打断，已落句子由 interruptNow 对齐
    if (!turn.text.trim()) {
      turn.imageResult?.(false);turn.imageResult=undefined;
      // A send is provisional until a real reply arrives. Remove by identity,
      // not text: retries may contain exactly the same words as earlier turns.
      const index = this.history.findIndex((m) => m.id === turn.userMessageId);
      if (index >= 0) this.history.splice(index, 1);
    }
    if (turn.opening && !turn.text.trim()) this.openingScheduled = false;
    turn.llmDone = true;
    this.maybeFinish(turn);
  }

  /** 一句成句 → 入展示队列（tts=null 时走驻留），并立刻发 streamSpeech 并发合成。 */
  private pushSentence(
    turn: Turn,
    sentence: string,
    cues: PerformanceCue[],
    identity: SentenceIdentity = {},
  ): void {
    if (turn.finished) return;
    const item: SentItem = {
      text: sentence, start: turn.text.length, offsets: characterOffsets(sentence),
      tts: null, cues, cueIdx: 0, message: null,
    };
    turn.text += sentence;
    turn.sentences.push(item);
    if (!sentence) return; // Ordered control-only units never enter history or speech.
    item.message = {
      id: identity.eventId || `${turn.id}-${turn.sentences.length - 1}`,
      ...(identity.eventId ? {eventId:identity.eventId} : {}),
      ...(identity.seq == null ? {} : {seq:identity.seq}),
      runId: turn.runId ?? turn.id,source:"meeting",
      role:"assistant",text:"",at:new Date().toISOString(),
    };
    if (turn.userMessage && turn.sentences.length === 1 && !this.presentationPaused && typeof requestAnimationFrame === "function") {
      // Align the first visible prefix to paint. Start the regular cadence from
      // that frame so a timer already due cannot reveal another prefix early.
      clearInterval(turn.timer);
      turn.firstFrame = requestAnimationFrame(() => {
        turn.firstFrame = undefined;
        if (this.turn !== turn || turn.finished) return;
        turn.timer = setInterval(() => this.displayTick(turn), DISPLAY_TICK_MS);
        this.displayTick(turn, true);
      });
    }
    if (turn.silentGame || this.voiceMuted || turn.audioAbort.signal.aborted) return;
    const cfg = getSettings();
    // Voice is optional; missing configuration is a valid text-only mode.
    if (!ttsConfigured(cfg.tts)) return;
    cancelWarmup();
    const tts: TtsItem = { controller: new AbortController(), chunks: [], pushed: 0, done: false };
    item.tts = tts;
    turn.inflight += 1;

    const firstAudio = turn.firstAudio;
    let releaseFirst: (() => void) | undefined;
    if (!firstAudio) turn.firstAudio = new Promise(resolve => { releaseFirst = resolve; });

    const settle = (err?: unknown): void => {
      releaseFirst?.();
      tts.done = true;
      turn.inflight -= 1;
      if (err !== undefined) this.reportTtsOnce(turn, toError(err));
      this.flushTts(turn);
      this.maybeFinish(turn);
    };

    // 任一条件触发即取消：回合被打断（abort）或语音被关掉（audioAbort）。
    const signal = AbortSignal.any([turn.abort.signal, turn.audioAbort.signal, tts.controller.signal]);

    const speak = async () => {
      if (firstAudio) await firstAudio;
      if (signal.aborted) return;
      await streamSpeech(sentence, {
        lang: resolveChatLang(cfg.general),
        signal,
        onSampleRate: (hz) => this.safe(() => this.player.setSampleRate(hz)),
        onChunk: (pcm) => {
          if (signal.aborted) return;
          releaseFirst?.();
          tts.chunks.push(pcm);
          this.flushTts(turn);
        },
      });
    };
    void speak().then(() => settle(), (err: unknown) => settle(err));
  }

  private reportTtsOnce(turn: Turn, err: Error): void {
    if (this.turn !== turn || turn.ttsErrorReported) return;
    turn.ttsErrorReported = true;
    this.events.onError(err);
  }

  /**
   * 按句供块：只有当前展示句（disp.idx）及其之前的句子允许向 player 供块；
   * 未轮到的句先在本地攒着——这样每句音频正好在该句展示时开声，句间停顿天然生效。
   */
  private flushTts(turn: Turn): void {
    if(this.presentationPaused||turn.silentGame)return;
    if (this.turn !== turn || turn.finished) return;
    const ss = turn.sentences;
    while (turn.pushIndex < ss.length && turn.pushIndex <= turn.disp.idx) {
      const item = ss[turn.pushIndex].tts;
      if (!item) {
        turn.pushIndex += 1;
        continue;
      }
      while (item.pushed < item.chunks.length) {
        const pcm = item.chunks[item.pushed];
        item.pushed += 1;
        this.safe(() => this.player.push(pcm));
        turn.pushedAudio = true;
      }
      if (!item.done) break;
      turn.pushIndex += 1;
    }
  }

  /** 播放 tick：逐字上屏 → 判切句 → 供 TTS 块 → 判收尾。 */
  private displayTick(turn: Turn, firstFrame = false): void {
    if(turn.silentGame){this.maybeFinish(turn);return;}
    if(this.presentationPaused)return;
    if (this.turn !== turn || turn.finished) return;
    this.flushTts(turn);
    const now = performance.now();
    if (now < turn.disp.pausedUntil) {
      this.maybeFinish(turn);
      return;
    }

    const g = getSettings().general;
    const active = turn.sentences[turn.disp.idx];
    // 没有正在展示的句子：交给收尾判定（切句全在后端，前端不再有「未断句尾部」）
    if (!active) {
      this.maybeFinish(turn);
      return;
    }
    // 逐字上屏：受文字速度封顶，不超过已产出长度。
    const target = active.offsets.length - 1;
    if (turn.disp.reveal < target) {
      const rate = charsPerSec(g.textSpeed);
      turn.disp.reveal =
        rate === Infinity
          ? target
          : Math.min(target, turn.disp.reveal + rate * (DISPLAY_TICK_MS / 1000));
      if (firstFrame) turn.disp.reveal = Math.max(1, turn.disp.reveal);
      if (turn.disp.reveal >= target) turn.disp.doneAt = now;
    }
    const shown = active.text.slice(0, visibleLength(active, turn.disp.reveal));
    if (shown !== turn.disp.emitted) {
      turn.disp.emitted = shown;
      this.lastDisplay = shown;
      this.events.onDisplay(shown);
      this.publishSeen(turn);
      void this.acknowledgeSeen(turn,turn.disp.reveal >= target);
      if (shown && this.phase === "thinking") this.setPhase("speaking");
    }

    const due = dueCues(active.cues, active.cueIdx, turn.disp.reveal, target);
    active.cueIdx = due.next;
    for (const cue of due.cues) this.fireCue(cue, turn);

    // 完整句的播完判定：TTS 开 = 音频播完；TTS 关/本句无音频 = 上屏完 + 按句长驻留。
    // Give a fully visible sentence a short grace period for its first PCM.
    // Once skipped, its audio must never interrupt the following sentence.
    if (active.tts && !active.tts.done && !active.tts.chunks.length &&
        turn.disp.doneAt > 0 && now - turn.disp.doneAt >= 1500) {
      active.tts.controller.abort();
      active.tts = null;
    }
    const tts = active.tts;
    const hasAudio = !!tts && !(tts.done && tts.chunks.length === 0);
    let ended = false;
    if (hasAudio && tts) {
      const audioDone =
        tts.done && turn.pushIndex > turn.disp.idx && !this.playerPlaying();
      ended = audioDone && turn.disp.reveal >= target;
    } else if (
      target === 0 || turn.disp.doneAt > 0 &&
      now - turn.disp.doneAt >= dwellMs(g.sentenceSpeed, target)
    ) {
      ended = true;
    }
    if (ended) {
      turn.disp.pausedUntil = target ? now + sentencePauseMs(g.sentenceSpeed) : now;
      turn.disp.idx += 1;
      turn.disp.reveal = 0;
      turn.disp.doneAt = 0;
      // Equal words in the next event still need their own history entry / ACK.
      turn.disp.emitted = "";
    }
    this.flushTts(turn);
    this.maybeFinish(turn);
  }

  /** Publish only observed prefixes. Generated but unseen replies are not history. */
  private publishSeen(turn: Turn): void {
    const seen = this.seenText(turn);
    if (!seen) return;
    if (turn.publishedThrough < 0 && turn.userMessage && !this.history.some(message => message.id === turn.userMessageId)) {
      turn.userMessage.runId=turn.runId ?? turn.id;turn.userMessage.source="meeting";
      this.history.push(turn.userMessage);this.events.onUserMessage(turn.userMessage);
    }
    // Earlier sentences are immutable. An interrupt can arrive midway through
    // the active one, before a display callback has published its prefix.
    for (let index = Math.max(0, turn.publishedThrough); index <= turn.disp.idx && index < turn.sentences.length; index++) {
      const item = turn.sentences[index];
      const message = item.message;
      if (!message) continue;
      const text = index < turn.disp.idx ? item.text : item.text.slice(0, visibleLength(item, turn.disp.reveal));
      if (!text || message.text === text) continue;
      if (!message.text && !this.history.some(existing => existing.id === message.id)) this.history.push(message);
      message.text = text;
      turn.publishedThrough = index;
      this.events.onSentence(message);
    }
  }

  private acknowledgeSeen(turn: Turn, force=false): Promise<void> {
    if (!turn.runId || turn.generation == null) return turn.ackQueue;
    const seen=this.seenText(turn);
    if (!force && Date.now()-turn.ackAt<100) return turn.ackQueue;
    turn.ackText=seen;turn.ackAt=Date.now();
    if(turn.ackRunning||turn.ackSentText===seen)return turn.ackQueue;
    const runId=turn.runId,generation=turn.generation;
    turn.ackRunning=true;
    turn.ackQueue=(async()=>{
      let retries=0;
      // A slow transport consumes the latest cumulative prefix, rather than
      // queueing an unbounded request for every typewriter frame.
      while(turn.ackSentText!==turn.ackText){
        const latest=turn.ackText;
        try{
          if(turn.owner)await acknowledgeDisplay(runId,generation,latest,turn.owner);
          else await acknowledgeDisplay(runId,generation,latest);
          turn.ackSentText=latest;retries=0;
        }
        catch(error){
          if(retries++<1){await new Promise(resolve=>setTimeout(resolve,100));continue;}
          if(!this.disposed)this.events.onError(toError(error));
          break;
        }
      }
    })().finally(()=>{turn.ackRunning=false;});
    return turn.ackQueue;
  }

  /** 收尾判定：LLM 流完 + TTS 请求全部完成 + 展示队列播完 + （若有音频）player 播空。 */
  private maybeFinish(turn: Turn): void {
    if (this.turn !== turn || turn.finished) return;
    if(turn.silentGame){if(turn.llmDone)this.discardGamePresentation(turn);return;}
    if (this.presentationPaused || turn.presentationSuspended) return;
    if (!turn.llmDone || turn.inflight > 0) return;
    if (turn.disp.idx < turn.sentences.length) return; // 还有句没播完
    if (turn.pushedAudio && this.playerPlaying()) return;
    this.completeTurn(turn);
  }

  private discardGamePresentation(turn:Turn):void {
    turn.finished=true;
    // This releases speech ownership, not the game task. Only the actually
    // displayed prefix is committed; a hidden stream never invents dialogue.
    void turn.presentationQueue.then(()=>this.acknowledgeSeen(turn,true)).then(async()=>{
      if(this.turn!==turn)return;
      await this.presentationAck(turn,'discarded');
      if(this.turn!==turn)return;
      clearInterval(turn.timer);
      this.turn=null;
      this.tryStage(stage=>stage.endPerformance(turn.id));
      this.setPhase('idle');
    }).catch(error=>{
      if(this.disposed||this.turn!==turn)return;
      this.events.onError(toError(error));
      // Lost acknowledgements are safe to retry, unlike game side effects.
      this.presentationRetry=setTimeout(()=>{
        this.presentationRetry=null;
        if(this.turn===turn){turn.finished=false;this.maybeFinish(turn);}
      },350);
    });
  }

  private silenceGame(turn:Turn):void {
    turn.silentGame=true;
    turn.audioAbort.abort();
    this.safe(()=>this.player.stop());
    this.tryStage(stage=>stage.cancelPerformance());
  }

  private completeTurn(turn: Turn): void {
    turn.finished = true;
    this.publishSeen(turn);
    void this.acknowledgeSeen(turn,true).then(async()=>{
      if(this.turn!==turn || this.presentationPaused || turn.presentationSuspended)return;
      await this.presentationAck(turn,'completed');
      if(this.turn!==turn)return;
      clearInterval(turn.timer);
      this.turn=null;
      // 各句已在 pushSentence 里逐句落账，这里只发「回合结束」信号。
      if(turn.text.trim()){
        const last=[...this.history].reverse().find(message=>message.role==='assistant');
        if(last)this.events.onAssistantDone(last);
      }
      this.tryStage(stage=>stage.endPerformance(turn.id));
      this.setPhase('idle');
    }).catch(error=>{if(!this.disposed&&this.turn===turn)this.events.onError(toError(error));})
      .finally(()=>{if(this.turn===turn)turn.finished=false;});
  }

  private playerPlaying(): boolean {
    try {
      return this.player.playing;
    } catch {
      return false;
    }
  }

  private applyVolume(): void {
    this.player.setVolume(
      this.voiceMuted ? 0 : getSettings().general.voiceVolume / 100,
    );
  }

  private setPhase(p: Phase): void {
    this.phase = p;
    this.emitStatus();
  }

  private emitStatus(): void {
    const s = this.status;
    if (s !== this.reported) {
      this.reported = s;
      this.events.onStatus(s);
    }
  }

  private fireCue(cue: PerformanceCue, turn: Turn): void {
    if(turn.presentation && this.sceneActive && cue.music)musicDirector.command(cue.music,turn.id);
    if(turn.presentation && this.sceneActive && cue.mood)musicDirector.cue(cue.mood,turn.id);
    if (turn.presentation) this.tryStage((st) => st.applyCue(cue, turn.id, turn.presentation!.revision));
  }

  private tryStage(fn: (s: Live2DStage) => void): void {
    try {
      fn(getStage());
    } catch {
      // 舞台未就绪/模型未加载：表情驱动静默降级
    }
  }

  private safe(fn: () => void): void {
    try {
      fn();
    } catch {
      // 依赖未实现/资源已释放时静默
    }
  }
}
