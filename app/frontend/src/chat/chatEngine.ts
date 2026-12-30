import {ambient} from "../audio/ambient";
import {musicDirector} from "../audio/director";
import {phoneSource} from "../lib/phoneActivity";
import {ServiceError} from "../lib/errors";
import {getSettings, newId, subscribe, updateGeneral} from "../lib/store";
import type {ChatMessage, ChatStatus, ImageRef, StoredMessage} from "../lib/types";
import type {PerformanceCue} from "../stage/performanceTypes";
import {getStage, type AvatarStage} from "../stage/stage";
import {interrupt as sendInterrupt, type ChatEvent} from "../services/chatClient";
import {meetingIdentity, meetingSnapshot, subscribeMeeting} from "../services/meetingClient";
import {currentDesktopVisit, desktopCompanionOnly} from "../services/desktopPresence";
import {takeBackDesktop} from "../services/desktopHandoff";
import {isDesktopStop} from "./desktopSpeech";
import {listeningCue} from "./listeningCue";
import {RecentSpellings} from "./recentSpellings";
import {PresentationBusy, transientMeetingError} from "../services/meetingRecovery";
import {meetingGeneration} from "../services/onboardingClient";
import {beginActivity, showActivity, hideActivity, endActivity} from "../services/stageActivity";
import {meetingBookmarks} from "../features/meeting/bookmarks";
import {AudioOutput} from "./audioOutput";
import {dueCues, expressionHoldMs} from "./cueScheduler";
import {DisplayClock} from "./displayClock";
import {DisplayHistory, type DisplayedTurn} from "./displayHistory";
import {DisplayReceipts} from "./displayReceipts";
import {Microphone} from "./microphone";
import {dwellMs, sentencePauseMs} from "./pacing";
import {HistoryReplay} from "./replay";
import {SpokenLines} from "./spokenLines";
import {subscribeReferenceChanged, voiceKey} from "../lib/asr";
import {SpeechQueue} from "./speech";
import {advanceSubtitle, appendSubtitle, revealFrame, seenText} from "./subtitles";
import {consumeTurn, type TurnRequest} from "./turnStream";

interface ChatEngineEvents {
  onDraftChanged?(): void;
  onStatus(status: ChatStatus): void;
  onUserMessage(message: ChatMessage): void;
  onAssistantStart(id: string): void;
  onDisplay(text: string): void;
  onSentence(message: ChatMessage): void;
  onAssistantDone(message: ChatMessage): void;
  onError(error: Error): void;
}

type Phase = "idle" | "thinking" | "speaking";
type ImageResult = (ok: boolean) => void;
type Input =
  | {kind: "message"; text: string; images: ImageRef[]; imageResult?: ImageResult; spoken?: boolean}
  | {kind: "opening"}
  | {kind: "screen" | "game"; generation: number};

type Owner = NonNullable<ReturnType<typeof meetingIdentity>>;
function sameOwner(expected: Owner | undefined, active = meetingIdentity()) {
  return expected?.clientId === active?.clientId && expected?.leaseId === active?.leaseId;
}

// Ordinary chat and a companion-only pet have different permissions even
// though neither has an explicit desktop visit.
function desktopScope() {
  return currentDesktopVisit() ?? (desktopCompanionOnly() ? null : undefined);
}
type Scope = ReturnType<typeof desktopScope>;

interface SpokenTurn {
  revision: number;
  owner?: Owner;
  scope: Scope;
  lastVisitRevision?: number;
  line?: string;
  ended?: boolean;
  retired?: boolean;
}

interface Turn extends TurnRequest, DisplayedTurn {
  showPinMatch?: () => void;
  imageResult?: ImageResult;
  owner: ReturnType<typeof meetingIdentity>;
  generation: number | null;
  presentationToken: string | null;
  speech: SpeechQueue;
  spokenInput: boolean;
  learnSpelling: boolean;
  audioUnavailable: boolean;
  /** Once the voice changes, even a later undo cannot authorize the rest of this reply. */
  voiceRetired: boolean;
  receipts: DisplayReceipts;
  clock: DisplayClock;
  retry?: ReturnType<typeof setTimeout>;
  finalizing?: Promise<void>;
  discardRetried?: boolean;
  resuming: boolean;
  /** Gameplay continues offscreen. Its unseen commentary must never play on return. */
  silentGame: boolean;
  llmDone: boolean;
  listeningPause?: {since: number; timeout: ReturnType<typeof setTimeout>};
  finished: boolean;
}

const PRESENTATION_RETRY_MS = 350;

function toError(reason: unknown) {
  return reason instanceof Error ? reason : new Error(String(reason));
}

function withStage(effect: (stage: AvatarStage) => void) {
  try { effect(getStage()); } catch { /* Dialogue is independent of avatar readiness. */ }
}

function documentHidden() {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** Own one conversation across navigation. Devices, timing, history and acknowledgements
 * each manage their own lifecycle; only this coordinator can advance or cancel a turn. */
export class ChatEngine {
  private readonly ledger: DisplayHistory;
  private readonly player = new AudioOutput({
    mouth: (value, playing) => withStage(stage => stage.setMouthOpen(value, playing)),
    unavailable: () => {
      void this.stopReplay();
      if (this.turn) {
        this.turn.audioUnavailable = true;
        this.stopSpeech(this.turn);
      }
    },
    rendered: () => this.turn?.speech.rendered(),
    drained: () => {
      this.turn?.speech.outputDrained();
      this.replay.drained();
      if (this.turn) this.wake(this.turn);
    },
  });
  private readonly recordings = new SpokenLines();
  private readonly replay = new HistoryReplay(this.player, this.recordings);
  private listeningPose?: ReturnType<typeof setTimeout>;
  // A transcript can still be waiting for the previous display receipt.
  // Ordinary dictation never supersedes typing or phone follow-ups. An active
  // desktop visit additionally parks unsent commands while the player speaks.
  private speechRevision = 0;
  private readonly spellings = new RecentSpellings();
  private spellingOwner?: Owner;
  private spellingEnabled = false;
  private readonly pendingDesktop = new Map<Input, Owner>();
  private drafts?: {owner: Owner; texts: string[]};
  private utterance?: SpokenTurn;
  private readonly microphone = new Microphone({
    visit: () => this.localDesktop(),
    speechStarted: () => {
      const owner = meetingIdentity(), scope = desktopScope();
      if (!sameOwner(this.spellingOwner, owner)) this.forgetSpellings();
      // A second acoustic onset can belong to the same pending transcript.
      // A retired prefix stays retired until that transcript ends. Bind it
      // to the first owner's scope, including "no desktop permission".
      const priorInput = this.utterance?.ended ? undefined : this.utterance;
      const retired = priorInput && (priorInput.retired || priorInput.revision !== this.speechRevision ||
        !sameOwner(priorInput.owner, owner) || priorInput.scope !== scope);
      const visit = this.localDesktop();
      const prior = this.turn;
      const onPhone = this.usingPhone();
      const line = !onPhone ? prior?.speech.renderedLine : undefined;
      if (!retired && line && prior && scope === undefined && owner && sameOwner(prior.owner, owner) &&
          !this.paused && !this.followUpOwner && !prior.finished && prior.llmDone &&
          !prior.opening && prior.screenGeneration === undefined && !prior.receipts.suspended) {
        // Only already-generated local audio can resume. In-flight work
        // (especially desktop input) always stops synchronously at onset.
        this.speechRevision++;
        if (!prior.listeningPause) {
          // If audio transport stalls, drop this buffer rather than replay
          // it or block the presentation forever. This never restarts input.
          prior.listeningPause = {
            since: performance.now(),
            timeout: setTimeout(() => {
              if (this.turn !== prior || !prior.listeningPause) return;
              if (this.utterance) this.utterance.retired = true;
              this.endListeningPause(false);
            }, 45_000),
          };
          prior.clock.stop();
          prior.speech.pause(true);
          this.player.setPaused(true);
        }
      } else if (this.phase !== "idle" && !onPhone) {
        // Barge-in stops only the current local answer, not committed inputs
        // waiting behind the phone. Keep draining even if VAD yields no text.
        this.interruptCurrent();
        if (prior?.spokenInput && prior.publishedThrough < 0 && !prior.finalizing)
          this.holdDraft(prior.userText, prior.owner);
        this.advanceFollowUps();
      } else {
        this.speechRevision++;
        this.endListeningPause(false);
        void this.stopReplay();
      }
      this.utterance = {
        revision: this.speechRevision, retired, owner: priorInput ? priorInput.owner : owner,
        scope: priorInput ? priorInput.scope : scope, lastVisitRevision: scope?.revision,
        line: priorInput?.line ?? line,
      };
      if (visit) this.retireDesktopQueue(true);
      if (this.paused) return;
      // VAD reports onset, but a discarded utterance has no transcript.
      clearTimeout(this.listeningPose);
      withStage(stage => stage.setScene("listening", true));
      this.listeningPose = setTimeout(() => this.finishListeningPose(), 2200);
    },
    transcript: text => {
      // A delayed decoder callback belongs to the utterance at onset. A stop,
      // new meeting or typed correction must not revive the old instruction.
      const utterance = this.utterance;
      if (!utterance || utterance.ended) return;
      utterance.ended = true;
      this.finishListeningPose();
      if (utterance.retired || utterance.revision !== this.speechRevision) {
        // No stale continuation can start work or grant authority. Only
        // withdrawal within the exact same visit remains meaningful.
        if (utterance.scope && utterance.scope === desktopScope() && sameOwner(utterance.owner) &&
            utterance.scope.leaseId === utterance.owner?.leaseId && isDesktopStop(text))
          takeBackDesktop(utterance.scope);
        return;
      }
      // A spoken instruction cannot gain desktop authority after onset.
      if (!sameOwner(utterance.owner) || utterance.scope !== desktopScope()) {
        this.endListeningPause(false);
        this.holdDraft(text, utterance.owner);
        return;
      }
      if (utterance.line && listeningCue(text, utterance.line)) {
        this.endListeningPause(true);
        this.holdDraft(text, utterance.owner);
        return;
      }
      if (this.turn?.listeningPause) {
        if (this.usingPhone()) this.endListeningPause(false);
        else this.interruptCurrent();
      }
      if (utterance.line && !utterance.scope && isDesktopStop(text)) return;
      const eligible = utterance.owner && this.spellingOwner && sameOwner(this.spellingOwner) &&
        this.spellingEnabled && !this.usingPhone() && utterance.scope === undefined && !isDesktopStop(text);
      this.submit(eligible ? this.spellings.apply(text) : text, [], undefined, this.speechRevision);
    },
    draft: (text, revision) => {
      const current = this.utterance;
      if (!current || current.ended || !sameOwner(current.owner) || current.scope !== desktopScope()) return;
      const visit = current.scope;
      if (visit?.revision !== revision || (visit && visit.leaseId !== current.owner?.leaseId)) return;
      // A prior confirmed stop still withdraws authority. A draft can
      // otherwise only be restored by this meeting's player.
      if (visit && isDesktopStop(text)) {
        this.utterance = undefined;
        takeBackDesktop(visit);
      } else if (!current.retired && current.revision === this.speechRevision)
        this.holdDraft(text, current.owner);
    },
    discarded: revision => {
      const current = this.utterance;
      if (!current || current.ended || current.lastVisitRevision !== revision) return;
      this.utterance = undefined;
      this.finishListeningPose();
      if (current.retired || current.revision !== this.speechRevision) return;
      this.endListeningPause(true);
    },
    statusChanged: () => {
      if (!this.listening) {
        this.spellingEnabled = false;
        this.endListeningPause(false);
        this.utterance = undefined;
        this.speechRevision++;
        this.finishListeningPose();
      }
      this.emitStatus();
    },
    error: reason => this.events.onError(toError(reason)),
  });

  private phase: Phase = "idle";
  private reported: ChatStatus = "idle";
  private turn: Turn | null = null;
  private sendQueue: Promise<void> = Promise.resolve();
  // Follow-ups belong to the current meeting. The phone never owns a second
  // chat engine, and waiting here keeps the current caption and mic intact.
  private readonly followUps: Array<{input: Extract<Input, {kind:"message"}>; scope: Scope}> = [];
  private followUpOwner?: Owner;
  private unwatchPhone?: () => void;
  private advancing = false;
  private session = 0;
  private stoppedMicLease?: string;
  private disposed = false;
  private openingScheduled = false;
  private voiceMuted = getSettings().general.voiceMuted === true;
  private readonly unsubscribe: () => void;
  private lastDisplay = "";
  private sceneActive = true;
  private paused = false;
  private pausedAt = 0;

  private readonly visibilityChanged = () => {
    this.applyVisibility();
    if (documentHidden()) void this.stopReplay();
  };

  constructor(private readonly events: ChatEngineEvents) {
    this.ledger = new DisplayHistory(events);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.visibilityChanged);
    this.applyVisibility();
    this.applyVolume();
    let voice = voiceKey(getSettings().tts);
    const syncVoice = () => {
      const next = voiceKey(getSettings().tts);
      if (voice === next) return;
      voice = next;
      this.recordings.clear();
      if (this.turn) {
        this.turn.voiceRetired = true;
        this.stopSpeech(this.turn);
      }
      void this.stopReplay();
    };
    const unwatchReference = subscribeReferenceChanged(syncVoice);
    let volumeOff = getSettings().general.voiceVolume === 0;
    const unwatchSettings = subscribe(() => {
      syncVoice();
      const {voiceMuted, voiceVolume, asrCorrection} = getSettings().general;
      if (!asrCorrection) {
        this.spellingEnabled = false;
        this.forgetSpellings();
        if (this.turn) this.turn.learnSpelling = false;
      }
      const becameSilent = !volumeOff && voiceVolume === 0;
      volumeOff = voiceVolume === 0;
      this.setMuted(voiceMuted === true);
      // The slider and the mute switch are independent. Do not change the
      // saved switch when the last audible sample is withdrawn by the slider.
      if (becameSilent && !this.voiceMuted) this.stopVoice();
      this.applyVolume();
      if (this.turn) this.wake(this.turn);
    });
    this.unsubscribe = () => { unwatchReference(); unwatchSettings(); };
  }

  get status(): ChatStatus {
    return this.phase !== "idle" ? this.phase : this.listening ? "listening" : "idle";
  }

  /** All subtitles may be visible before the voice finishes. */
  get replyTextShown(): boolean {
    const turn = this.turn;
    if (!turn) return true;
    const last = turn.sentences.length - 1;
    return turn.llmDone && last >= 0 && (turn.disp.idx > last ||
      (turn.disp.idx === last && turn.disp.emitted === turn.sentences[last].text));
  }

  get listening() { return this.microphone.listening; }
  get microphoneActive() { return this.microphone.active; }
  get muted() { return this.voiceMuted; }
  get display() { return this.lastDisplay; }
  get history() { return this.ledger.messages; }

  private localDesktop() {
    const visit = currentDesktopVisit();
    return visit && visit.leaseId === meetingIdentity()?.leaseId &&
      !this.followUpOwner && !this.usingPhone() ? visit : undefined;
  }

  get heldDrafts() {
    return this.drafts && sameOwner(this.drafts.owner) ? this.drafts.texts.length : 0;
  }

  private forgetSpellings() {
    this.spellings.clear();
    this.spellingOwner = undefined;
  }

  private holdDraft(text: string, owner: Owner | undefined) {
    if (this.disposed || !text.trim() || !owner || !sameOwner(owner)) return;
    if (!this.drafts || !sameOwner(this.drafts.owner, owner)) this.drafts = {owner, texts: []};
    this.drafts.texts.push(text);
    this.events.onDraftChanged?.();
  }

  private retireDesktopQueue(recover: boolean) {
    for (const [input, owner] of this.pendingDesktop) {
      this.pendingDesktop.delete(input);
      if (input.kind !== "message") continue;
      if (input.imageResult) input.imageResult(false);
      else if (recover) this.holdDraft(input.text, owner);
    }
  }

  /** Swap locally. A draft has no message ID, tool permission, or journal entry. */
  restoreDraft(editing: string) {
    if (!this.drafts || !this.heldDrafts) return editing;
    const held = this.drafts.texts.shift()!;
    if (editing) this.drafts.texts.push(editing);
    this.events.onDraftChanged?.();
    return held;
  }

  private endListeningPause(resume: boolean) {
    const turn = this.turn;
    if (!turn?.listeningPause) return;
    if (!resume || this.paused || !this.sceneActive || documentHidden() || this.usingPhone() ||
        desktopScope() !== undefined || !sameOwner(turn.owner)) {
      this.stopSpeech(turn);
      return;
    }
    const held = performance.now() - turn.listeningPause.since;
    clearTimeout(turn.listeningPause.timeout);
    turn.listeningPause = undefined;
    if (turn.disp.doneAt) turn.disp.doneAt += held;
    if (turn.disp.pausedUntil) turn.disp.pausedUntil += held;
    turn.speech.pause(false);
    this.player.setPaused(false);
    this.wake(turn);
  }

  private finishListeningPose() {
    if (this.listeningPose === undefined) return;
    clearTimeout(this.listeningPose);
    this.listeningPose = undefined;
    withStage(stage => stage.setScene("listening", false));
  }

  async startListening() {
    this.stoppedMicLease = undefined;
    if (!this.disposed && !this.microphone.active) {
      this.spellingEnabled = getSettings().general.asrCorrection === true;
      await this.microphone.start();
    }
  }
  stopListening() { this.microphone.stop(); }
  suspendMic() { this.microphone.suspend(); }
  resumeMic() {
    if (this.stoppedMicLease && this.stoppedMicLease === meetingIdentity()?.leaseId) return;
    if (!this.disposed) {
      if (!this.microphone.active) this.spellingEnabled = getSettings().general.asrCorrection === true;
      this.microphone.resume(!!getSettings().general.microphoneEnabled);
    }
  }

  setMuted(muted: boolean) {
    if (this.voiceMuted === muted) return;
    this.voiceMuted = muted;
    if (getSettings().general.voiceMuted !== muted) updateGeneral({voiceMuted: muted});
    this.applyVolume();
    if (muted) this.stopVoice();
    else if (this.turn) this.turn.audioUnavailable = false;
  }

  private stopVoice() {
    if (this.turn) this.stopSpeech(this.turn);
    else void this.stopReplay();
  }

  async replayMessage(message: ChatMessage) {
    if (!this.disposed && this.phase === "idle" && !this.turn) await this.replay.play(message);
  }

  stopReplay() { return this.replay.stop(); }

  loadHistory(messages: StoredMessage[]) {
    this.retireDesktopQueue(false);
    this.drafts = undefined;
    this.forgetSpellings();
    this.speechRevision++;
    this.recordings.clear();
    this.clearFollowUps();
    withStage(stage => stage.cancelPerformance());
    if (this.turn) void this.interruptNow(false);
    void this.stopReplay();
    this.player.stop();
    this.lastDisplay = this.ledger.restore(messages);
    this.events.onDisplay(this.lastDisplay);
  }

  sendText(text: string, images: ImageRef[] = [], imageResult?: ImageResult) {
    this.submit(text, images, imageResult);
  }

  private submit(text: string, images: ImageRef[], imageResult?: ImageResult, speechRevision?: number) {
    const trimmed = text.trim();
    if (!trimmed && !images.length) return;
    const owner = meetingIdentity(), scope = desktopScope();
    // Explicit withdrawal is local even when the phone owns attention.
    if (scope && scope.leaseId === owner?.leaseId && isDesktopStop(trimmed)) {
      this.utterance = undefined;
      takeBackDesktop(scope);
      imageResult?.(false);
      return;
    }
    if (scope && this.localDesktop() && speechRevision === undefined &&
        (this.microphone.conflictsWithTyping(scope) || (this.utterance?.scope === scope &&
          !this.utterance.ended && this.utterance.revision === this.speechRevision))) {
      if (imageResult) imageResult(false);
      else this.holdDraft(text, owner);
      return;
    }
    this.finishListeningPose();
    const input = {kind:"message" as const, text:trimmed, images, imageResult, spoken:speechRevision !== undefined};
    if (owner && !this.disposed && (this.followUpOwner || this.usingPhone())) {
      if (this.followUpOwner && !sameOwner(this.followUpOwner, owner)) this.clearFollowUps();
      this.followUpOwner ??= owner;
      this.followUps.push({input, scope});
      this.unwatchPhone ??= subscribeMeeting(() => this.advanceFollowUps());
      this.advanceFollowUps();
      return;
    }
    if (speechRevision === undefined) this.speechRevision++;
    this.enqueue(input, speechRevision);
  }

  private usingPhone() {
    return !!phoneSource(meetingSnapshot().attention.activity);
  }

  private clearFollowUps() {
    this.unwatchPhone?.();
    this.unwatchPhone = undefined;
    this.followUpOwner = undefined;
    for (const {input} of this.followUps.splice(0)) input.imageResult?.(false);
  }

  private advanceFollowUps() {
    const owner = this.followUpOwner;
    if (!owner) return;
    if (this.disposed || !sameOwner(owner)) {
      this.clearFollowUps();
      return;
    }
    if (this.advancing || this.turn || this.usingPhone()) return;
    if (!this.followUps.length) {
      this.clearFollowUps();
      return;
    }
    this.advancing = true;
    this.sendQueue = this.sendQueue.then(async () => {
      await this.stopReplay();
      if (this.followUpOwner !== owner || !sameOwner(owner) || this.turn || this.usingPhone()) return;
      const next = this.followUps.shift();
      if (!next) return;
      if (next.scope !== desktopScope() || (next.scope && next.scope.leaseId !== owner.leaseId)) {
        if (next.input.imageResult) next.input.imageResult(false);
        else this.holdDraft(next.input.text, owner);
        return;
      }
      this.begin(next.input);
    }).catch(reason => {
      this.clearFollowUps();
      this.events.onError(toError(reason));
    }).finally(() => {
      this.advancing = false;
      this.advanceFollowUps();
    });
  }

  sendScreenReaction(generation: number) { this.enqueue({kind: "screen", generation}); }
  sendGameDecision(generation: number) { this.enqueue({kind: "game", generation}); }

  beginFirstMeeting() {
    if (this.disposed || this.openingScheduled || this.phase !== "idle") return;
    this.openingScheduled = true;
    this.enqueue({kind: "opening"});
  }

  private canStart(input: Input) {
    if (this.disposed) return false;
    if (input.kind === "message" || input.kind === "opening") return true;
    return !this.followUpOwner && this.phase === "idle" && !this.turn && !!meetingIdentity() && (input.kind === "game" || !this.paused);
  }

  private enqueue(input: Input, speechRevision?: number) {
    if (!this.canStart(input)) return;
    const session = this.session;
    const owner = meetingIdentity();
    const scope = input.kind === "message" ? desktopScope() : undefined;
    if (scope && owner) this.pendingDesktop.set(input, owner);
    const desktopCurrent = () => input.kind !== "message" || (sameOwner(owner) && desktopScope() === scope &&
      (!scope || (this.pendingDesktop.has(input) && scope.leaseId === owner?.leaseId)));
    const current = () => session === this.session && this.canStart(input) &&
      desktopCurrent() &&
      (speechRevision === undefined || (speechRevision === this.speechRevision &&
        sameOwner(owner) && !this.paused));
    const discard = () => {
      if (input.kind !== "message") return;
      if (scope && !this.pendingDesktop.delete(input)) return;
      if (input.imageResult) input.imageResult(false);
      else if (session === this.session && (desktopScope() !== scope || input.spoken)) this.holdDraft(input.text, owner);
    };
    // Never submit a new request ahead of the previous turn's interrupt receipt.
    this.sendQueue = this.sendQueue.then(async () => {
      if (!current()) return discard();
      await this.stopReplay();
      if (!current()) return discard();
      if (this.turn) await this.interruptNow(true);
      if (!current()) return discard();
      this.begin(input);
      this.pendingDesktop.delete(input);
    }).catch(reason => {
      discard();
      this.events.onError(toError(reason));
    });
  }

  private begin(input: Input) {
    if (!getSettings().llm.url) {
      if (input.kind === "message") input.imageResult?.(false);
      this.events.onError(new ServiceError("llm", "unconfigured"));
      return;
    }
    // A spoken correction already stopped the previous output at onset.
    // Only clear audio still in flight, never reset an idle worklet on submit.
    if (this.player.playing) this.player.stop();
    const user = input.kind === "message" ? input : null;
    const screenGeneration = input.kind === "screen" ? input.generation
      : input.kind === "game" ? {game: input.generation} : undefined;
    const report = (reason: unknown) => {
      if (!this.disposed) this.events.onError(toError(reason));
    };
    const turn: Turn = {
      id: newId("m"),
      abort: new AbortController(),
      presentation: null,
      presentationToken: null,
      owner: meetingIdentity(),
      showPinMatch: user ? meetingBookmarks()?.beginReply() : undefined,
      generation: meetingGeneration(),
      opening: input.kind === "opening",
      userText: user?.text ?? "",
      spokenInput: !!user?.spoken,
      learnSpelling: !!user && !user.spoken && !user.images.length && desktopScope() === undefined &&
        getSettings().general.asrCorrection === true,
      images: user?.images ?? [],
      imageResult: user?.imageResult,
      userMessage: user ? {
        id: newId("m"), role: "user", text: user.text, at: new Date().toISOString(),
        ...(user.images.length ? {images: user.images} : {}),
      } : null,
      screenGeneration,
      silentGame: input.kind === "game" && this.paused,
      runId: null,
      text: "",
      sentences: [],
      disp: {idx: 0, reveal: 0, doneAt: 0, pausedUntil: 0, emitted: ""},
      publishedThrough: -1,
      receipts: new DisplayReceipts(report),
      speech: new SpeechQueue(this.player, () => this.wake(turn), report, this.recordings),
      clock: new DisplayClock(first => this.displayTick(turn, first)),
      audioUnavailable: false,
      voiceRetired: false,
      resuming: false,
      llmDone: false,
      finished: false,
    };
    this.turn = turn;
    if (user && !this.paused) ambient.sound("send");
    turn.speech.pause(this.paused);
    withStage(stage => {
      stage.beginPerformance(turn.id);
      turn.presentation = stage.getPresentation();
    });
    if (!turn.silentGame && turn.presentation && !turn.opening) beginActivity(turn.id,turn.owner?.leaseId);
    if (screenGeneration === undefined) this.startReply(turn);
    void this.runTurn(turn);
  }

  private startReply(turn: Turn) {
    this.lastDisplay = "";
    this.events.onAssistantStart(turn.id);
    this.setPhase("thinking");
  }

  private async runTurn(turn: Turn) {
    try {
      await consumeTurn(turn, {
        output: event => this.accept(turn, event),
      });
    } catch (reason) {
      endActivity(turn.id, true);
      if (this.turn === turn) this.events.onError(toError(reason));
    }
    if (this.turn !== turn) return;
    if (!turn.text.trim()) {
      turn.imageResult?.(false);
      turn.imageResult = undefined;
      this.ledger.discardUnanswered(turn.userMessage);
      if (turn.opening) this.openingScheduled = false;
    }
    turn.llmDone = true;
    this.maybeFinish(turn);
  }

  private accept(turn: Turn, event: Extract<ChatEvent, {t: "sentence" | "done" | "tool_activity"}>) {
    if (this.turn !== turn || turn.finished) return;
    if (event.t === "tool_activity") {
      if (!turn.silentGame && !this.paused && !documentHidden() && this.sceneActive &&
          meetingIdentity()?.leaseId === turn.owner?.leaseId) showActivity(turn.id, event);
      return;
    }
    if (event.generation != null) turn.generation = event.generation;
    if (event.presentationToken) turn.presentationToken = event.presentationToken;
    if (event.runId) turn.runId = event.runId;
    if (event.t === "sentence") {
      if (event.text.trim()) {
        if (turn.screenGeneration !== undefined && !turn.silentGame && !turn.text) this.startReply(turn);
        turn.imageResult?.(true);
        turn.imageResult = undefined;
      }
      if (event.runId && turn.userMessage) {
        const message = turn.userMessage;
        message.runId = event.runId;
        message.source = "meeting";
        if (event.userEventId) message.id = message.eventId = event.userEventId;
        if (event.userSeq != null) message.seq = event.userSeq;
      }
      const index = turn.sentences.length;
      appendSubtitle(turn, event.text, event.cues, event);
      if (!turn.silentGame && !this.paused) {
        if (index === 0 && turn.userMessage && event.text) turn.clock.firstPaint();
        else if (index === turn.disp.idx) turn.clock.schedule();
      }
      if (!turn.silentGame && !turn.voiceRetired && !turn.audioUnavailable && !this.voiceMuted) {
        turn.speech.enqueue(index, event.text, event.cues, turn.opening, event);
      }
    } else if (event.suppressed && typeof turn.screenGeneration === "object") {
      this.silenceGame(turn);
    }
    if (this.paused) this.applyVisibility();
  }

  setSceneActive(active: boolean) {
    if (!active && this.turn && this.replyTextShown) this.stopSpeech(this.turn);
    this.sceneActive = active;
    this.applyVisibility();
  }

  private applyVisibility() {
    const hidden = !this.sceneActive || documentHidden();
    if (hidden) {
      this.endListeningPause(false);
      this.finishListeningPose();
      hideActivity();
    }
    const turn = this.turn;
    if (turn && typeof turn.screenGeneration === "object" && (hidden || turn.silentGame)) {
      this.silenceGame(turn);
      this.setPaused(hidden);
      this.maybeFinish(turn);
      return;
    }
    // All text is already visible when terminal acknowledgement begins.
    // Hiding here must not send a second, contradictory pause for its token.
    if (turn?.finished) return this.setPaused(hidden);
    if (hidden && turn?.presentationToken) {
      this.setPaused(true);
      turn.receipts.suspend(turn, reason => this.retirePresentation(turn, reason));
      return;
    }
    if (!hidden && turn?.receipts.suspended) {
      this.resumePresentation(turn);
      return;
    }
    this.setPaused(hidden);
  }

  private setPaused(paused: boolean) {
    if (paused === this.paused) return;
    this.paused = paused;
    withStage(stage => stage.pausePerformance(paused));
    this.player.setPaused(paused);
    const turn = this.turn;
    const now = performance.now();
    if (paused) {
      this.pausedAt = now;
      turn?.clock.stop();
      turn?.speech.pause(true);
    } else if (turn) {
      // Hidden time does not count toward a subtitle's dwell or audio grace.
      const elapsed = now - this.pausedAt;
      if (turn.disp.doneAt) turn.disp.doneAt += elapsed;
      if (turn.disp.pausedUntil) turn.disp.pausedUntil += elapsed;
      turn.speech.pause(false);
      this.wake(turn);
    }
  }

  private retry(turn: Turn, action: () => void) {
    if (this.turn !== turn || turn.retry !== undefined) return;
    turn.retry = setTimeout(() => {
      turn.retry = undefined;
      if (this.turn === turn) action();
    }, PRESENTATION_RETRY_MS);
  }

  private resumePresentation(turn: Turn) {
    if (turn.resuming) return;
    this.retry(turn, async () => {
      if (!this.sceneActive || documentHidden()) return;
      turn.resuming = true;
      try {
        await turn.receipts.present(turn, "resume");
        if (this.turn !== turn || !this.sceneActive || documentHidden() || turn.receipts.suspended) return;
        withStage(stage => stage.beginPerformance(turn.id));
        this.setPaused(false);
      } catch (reason) {
        if (!(reason instanceof PresentationBusy)) this.retirePresentation(turn, reason);
      } finally {
        turn.resuming = false;
        if (this.turn === turn && this.paused) this.applyVisibility();
      }
    });
  }

  /** The service refused this token. Retire the local drawing and sound,
   * never stop the activity that may now own the server. */
  private retirePresentation(turn: Turn, reason: unknown) {
    if (this.turn !== turn) return;
    void this.interruptNow(false);
    this.applyVisibility();
    this.advanceFollowUps();
    this.events.onError(toError(reason));
  }

  interrupt() {
    this.clearFollowUps();
    this.interruptCurrent();
  }

  /** Emergency stop also retires unsent work and pending microphone starts.
   * Keep the meeting, visible draft and saved microphone preference intact. */
  handBackDesktop() {
    this.session++;
    this.stoppedMicLease = meetingIdentity()?.leaseId;
    this.stopListening();
    // Don't cancel phone work or erase its FIFO. Each queued local request
    // checks the original owner and desktop scope again before it can run.
    if (this.usingPhone()) {
      this.speechRevision++;
      if (this.turn) this.stopSpeech(this.turn);
      else { void this.stopReplay(); this.player.stop(); }
    } else this.interruptCurrent();
    this.retireDesktopQueue(true);
    this.advanceFollowUps();
  }

  private interruptCurrent() {
    this.speechRevision++;
    if (!this.turn) {
      hideActivity();
      void this.stopReplay();
      this.player.stop();
      withStage(stage => stage.cancelPerformance());
      return;
    }
    // interruptNow detaches this turn synchronously. A duplicate onset has
    // no turn to stop, but even an immediate follow-up gets its own stop.
    const done = this.interruptNow(true);
    this.sendQueue = this.sendQueue.then(() => done);
  }

  /** Flush observed text and any replay capability before the lease is revoked. */
  finishMeeting() {
    this.retireDesktopQueue(false);
    this.drafts = undefined;
    this.forgetSpellings();
    this.recordings.clear();
    this.clearFollowUps();
    this.session++;
    if (!this.turn) withStage(stage => stage.cancelPerformance());
    const replayStopped = this.stopReplay();
    const done = this.interruptNow(true);
    this.sendQueue = this.sendQueue.then(async () => { await Promise.all([done, replayStopped]); });
    this.suspendMic();
    return this.sendQueue;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.retireDesktopQueue(false);
    this.drafts = undefined;
    this.forgetSpellings();
    this.recordings.clear();
    this.clearFollowUps();
    void this.stopReplay();
    this.unsubscribe();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.visibilityChanged);
    void this.interruptNow(false);
    this.stopListening();
    this.player.dispose();
  }

  private interruptNow(persist: boolean): Promise<void> {
    const turn = this.turn;
    if (!turn) {
      this.player.stop();
      return Promise.resolve();
    }
    if (persist && turn.finalizing) return turn.finalizing;
    this.turn = null;
    turn.finished = true;
    turn.imageResult?.(false);
    turn.imageResult = undefined;
    endActivity(turn.id, true);
    turn.abort.abort();
    turn.clock.stop();
    clearTimeout(turn.retry);
    this.stopSpeech(turn);
    this.ledger.publish(turn);
    const done = persist ? this.persistInterrupt(turn) : Promise.resolve();
    turn.interruptionDone = done;
    this.notifyDone(turn);
    withStage(stage => stage.cancelPerformance());
    this.setPhase("idle");
    return done;
  }

  private async persistInterrupt(turn: Turn) {
    const seen = seenText(turn);
    if (turn.runId && turn.owner && turn.generation != null) {
      // The terminal receipt carries the exact prefix and retires presentation
      // together. Suspending first would admit phone work between these steps.
      turn.receipts.retire();
      const visible = new Set(turn.sentences.filter(item => item.message?.text)
        .map(item => item.message?.eventId));
      const playback = turn.speech.playback().filter(line => visible.has(line.eventId));
      if (playback.length) {
        return sendInterrupt(turn.userText, seen, turn.generation, turn.runId, turn.owner, undefined, playback);
      }
      return sendInterrupt(turn.userText, seen, turn.generation, turn.runId, turn.owner);
    }
    await turn.receipts.record(turn, true);
    await turn.receipts.present(turn, "stopped").catch(() => {});
    if (turn.runId) return sendInterrupt(turn.userText, seen, turn.generation ?? undefined, turn.runId, turn.owner);
    if (turn.owner && !turn.opening) {
      return sendInterrupt(turn.userText, seen, turn.generation ?? undefined, undefined, turn.owner, turn.id);
    }
    return turn.generation == null ? sendInterrupt(turn.userText, seen) : sendInterrupt(turn.userText, seen, turn.generation);
  }

  private stopSpeech(turn: Turn) {
    turn.speech.clear();
    this.player.stop();
    if (turn.listeningPause) {
      clearTimeout(turn.listeningPause.timeout);
      turn.listeningPause = undefined;
      // Reset only after clearing the old samples. A new turn shares this device.
      this.player.setPaused(this.paused);
    }
    this.wake(turn);
  }

  private silenceGame(turn: Turn) {
    endActivity(turn.id, true);
    turn.silentGame = true;
    this.stopSpeech(turn);
    withStage(stage => stage.cancelPerformance());
  }

  private wake(turn: Turn) {
    if (this.turn !== turn || this.paused || turn.listeningPause || turn.finished || turn.silentGame) return;
    if (turn.disp.idx < turn.sentences.length) turn.clock.schedule();
    else this.maybeFinish(turn);
  }

  /** Advance a single visible frame. Long waits use a deadline or an audio callback. */
  private displayTick(turn: Turn, firstFrame = false) {
    if (this.turn !== turn || turn.finished || this.paused || turn.listeningPause || turn.silentGame) return;
    const {disp, clock, speech} = turn;
    const now = performance.now();
    if (now < disp.pausedUntil) return clock.schedule(disp.pausedUntil - now);
    const item = turn.sentences[disp.idx];
    if (!item) return this.maybeFinish(turn);
    const {textSpeed, sentenceSpeed} = getSettings().general;
    if (disp.reveal === 0 && !disp.doneAt && turn.presentation) {
      const hold = expressionHoldMs(item.cues, item.length, sentenceSpeed);
      withStage(stage => stage.beginSentence(turn.id, hold, item.cues));
    }
    const shown = revealFrame(disp, item, textSpeed, now, firstFrame);
    if (shown !== undefined) {
      if (shown && item.recalledPin) {
        turn.showPinMatch?.();
        turn.showPinMatch = undefined;
      }
      this.lastDisplay = shown;
      this.events.onDisplay(shown);
      this.ledger.publish(turn);
      void turn.receipts.record(turn, disp.reveal >= item.length);
      if (shown && this.phase === "thinking") this.setPhase("speaking");
    }
    // Keep first-audio priority, but do not play a prefetched line in the
    // preceding subtitle's pause. Control-only units still advance in order.
    if (disp.emitted || !item.length) speech.advance(disp.idx);
    if (item.cueIdx < item.cues.length) {
      const due = dueCues(item.cues, item.cueIdx, disp.reveal, item.length);
      item.cueIdx = due.next;
      for (const cue of due.cues) this.fireCue(cue, turn);
    }
    if (disp.reveal < item.length) return clock.schedule();

    const elapsed = Math.max(0, now - disp.doneAt);
    const audio = speech.state(elapsed);
    if (audio === "playing") return; // Synthesis completion or device drain wakes the next frame.
    if (audio === "waiting") return clock.schedule(speech.firstAudioGrace - elapsed);
    if (audio === "silent" && item.length) {
      const remaining = dwellMs(sentenceSpeed, item.length) - elapsed;
      if (remaining > 0) return clock.schedule(remaining);
    }

    // Count a played silent tail toward the selected pause, but only for
    // time the full subtitle was already visible. Never cut audio or read time.
    const playedPause = audio === "drained" ? Math.min(elapsed, speech.trailingQuietMs) : 0;
    const pause = item.length ? Math.max(0, sentencePauseMs(sentenceSpeed) - playedPause) : 0;
    advanceSubtitle(disp, now + pause);
    if (disp.idx < turn.sentences.length) clock.schedule(pause);
    this.maybeFinish(turn);
  }

  private maybeFinish(turn: Turn) {
    if (this.turn !== turn || turn.finished || turn.listeningPause || !turn.llmDone) return;
    if (!turn.silentGame && (this.paused || turn.receipts.suspended || turn.disp.idx < turn.sentences.length)) return;
    turn.finished = true;
    turn.clock.stop();
    if (!turn.silentGame) this.ledger.publish(turn);
    turn.finalizing = this.releasePresentation(turn);
  }

  private async releasePresentation(turn: Turn) {
    try {
      await turn.receipts.record(turn, true);
      if (this.turn !== turn) return;
      await turn.receipts.present(turn, turn.silentGame ? "discarded" : "completed");
      if (this.turn !== turn) return;
      this.turn = null;
      clearTimeout(turn.retry);
      endActivity(turn.id);
      if (turn.userMessage && turn.publishedThrough >= 0 && turn.owner && sameOwner(turn.owner) &&
          getSettings().general.asrCorrection) {
        if (!sameOwner(this.spellingOwner)) this.forgetSpellings();
        this.spellingOwner = turn.owner;
        this.spellings.advance(turn.learnSpelling ? turn.userText : "");
      }
      if (!turn.silentGame) this.notifyDone(turn);
      withStage(stage => stage.endPerformance(turn.id));
      this.setPhase("idle");
      this.advanceFollowUps();
    } catch (reason) {
      if (this.turn !== turn) return;
      // A discarded game decision has no visible side effects and its release
      // is idempotent. A stale terminal grant must never loop or resend chat.
      if (turn.silentGame && !turn.discardRetried && transientMeetingError(reason) &&
          meetingIdentity()?.leaseId === turn.owner?.leaseId) {
        turn.discardRetried = true;
        turn.finished = false;
        turn.finalizing = undefined;
        this.retry(turn, () => this.maybeFinish(turn));
        return;
      }
      this.retirePresentation(turn, reason);
    }
  }

  private notifyDone(turn: Turn) {
    const last = turn.sentences[turn.publishedThrough]?.message;
    if (last) this.events.onAssistantDone(last);
  }

  private applyVolume() {
    this.player.volume(this.voiceMuted ? 0 : getSettings().general.voiceVolume / 100);
  }

  private setPhase(phase: Phase) {
    this.phase = phase;
    this.emitStatus();
  }

  private emitStatus() {
    const status = this.status;
    if (status !== this.reported) {
      this.reported = status;
      this.events.onStatus(status);
    }
  }

  private fireCue(cue: PerformanceCue, turn: Turn) {
    const presentation = turn.presentation;
    if (!presentation) return;
    if (this.sceneActive && cue.music) musicDirector.command(cue.music, turn.id);
    if (this.sceneActive && cue.mood) musicDirector.cue(cue.mood, turn.id);
    withStage(stage => stage.applyCue(cue, turn.id, presentation.revision));
  }
}
