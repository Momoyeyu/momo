import {afterEach, beforeEach, expect, it, vi} from "vitest";
import type {ChatMessage} from "../lib/types";
import {acquireReplay, acknowledgePresentation} from "../services/meetingClient";
import {streamSpeech} from "../services/ttsClient";
import {SpokenLines} from "./spokenLines";
import {HistoryReplay} from "./replay";

vi.mock("../services/meetingClient", () => ({
  meetingIdentity: () => ({clientId:"owner", leaseId:"meeting"}),
  acquireReplay: vi.fn(),
  acknowledgePresentation: vi.fn(),
}));
vi.mock("../lib/store", () => ({
  getSettings: () => ({tts:{url:"http://speech.test",voice:"test"},general:{lang:"zh",chatLang:"zh"}}),
}));
vi.mock("../i18n", () => ({resolveChatLang: () => "zh"}));
vi.mock("../services/ttsClient", () => ({streamSpeech: vi.fn()}));

const message: ChatMessage = {
  role:"assistant", id:"row", runId:"run", eventId:"event", text:"Displayed", at:"t",
};
const permit = {runId:"run",token:"permission",generation:2,text:"Recorded reply"};
const output = {stop:vi.fn(), push:vi.fn(), setPaused:vi.fn(), sampleRate:vi.fn(), playing:false};
const grant = vi.mocked(acquireReplay);
const ack = vi.mocked(acknowledgePresentation);
const speech = vi.mocked(streamSpeech);
const outcomes = () => ack.mock.calls.map(([, , , outcome, text]) => [outcome, text]);
beforeEach(() => {
  grant.mockResolvedValue(permit);
  ack.mockResolvedValue(undefined);
  speech.mockResolvedValue(undefined);
  output.playing = false;
});
afterEach(() => vi.resetAllMocks());

it.each(["qq", "feishu", "wechat", "virtual", "third-party", ""])(
  "never requests a replay grant or speech for an external or unknown source (%s)", async source => {
    const replay = new HistoryReplay(output);
    await replay.play({...message, source});
    expect(grant).not.toHaveBeenCalled();
    expect(speech).not.toHaveBeenCalled();
    expect(output.push).not.toHaveBeenCalled();
    expect(ack).not.toHaveBeenCalled();
  },
);

it("rejects unlabelled remote records but allows the next local sentence", async () => {
  const replay = new HistoryReplay(output);
  for (const metadata of [{peerId:"dm9"}, {externalMessageId:"m1"}, {speakerName:"Rin"},
    {conversationName:"Study"}, {tenantId:"t1"}, {threadId:"th1"}, {displayParts:[{type:"image"}]}]) {
    await replay.play({...message, ...metadata});
  }
  expect(grant).not.toHaveBeenCalled();
  expect(speech).not.toHaveBeenCalled();
  await replay.play({...message, source:"meeting"});
  expect(grant).toHaveBeenCalledExactlyOnceWith(message.runId, message.eventId);
  expect(speech).toHaveBeenCalledOnce();
});

it("releases a late replay grant once, before the next turn can start", async () => {
  const replay = new HistoryReplay(output);
  let grantPermit!: (value: typeof permit) => void;
  grant.mockReturnValueOnce(new Promise(resolve => { grantPermit = resolve; }));
  const playing = replay.play(message);
  const release = vi.fn();
  const stopping = replay.stop().then(release);
  await Promise.resolve();
  expect(release).not.toHaveBeenCalled();
  grantPermit(permit);
  await Promise.all([stopping, playing]);
  expect(speech).not.toHaveBeenCalled();
  expect(outcomes()).toEqual([["stopped", ""]]);
});

it("waits for the actual player to drain and shares a terminal acknowledgement", async () => {
  const replay = new HistoryReplay(output);
  output.playing = true;
  let complete!: () => void;
  ack.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
  const playing = replay.play(message);
  await Promise.resolve();
  await Promise.resolve();
  expect(ack).not.toHaveBeenCalled();
  expect(speech).toHaveBeenCalledWith(permit.text,expect.objectContaining({intent:{scene:"replay"}}));
  output.playing = false;
  replay.drained();
  await Promise.resolve();
  const stopping = replay.stop();
  complete();
  await Promise.all([playing, stopping]);
  expect(outcomes()).toEqual([["completed", permit.text]]);
});

it("never plays late PCM or lets an old stream error stop a newer replay", async () => {
  const replay = new HistoryReplay(output);
  let fail!: (reason: Error) => void;
  speech.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  const first = replay.play(message);
  await Promise.resolve();
  await replay.stop();
  const second = replay.play(message);
  const callbacks = speech.mock.calls[0][1];
  callbacks.onChunk(new Uint8Array(8));
  callbacks.onSampleRate?.(8000);
  fail(new Error("Old connection closed"));
  await expect(first).rejects.toThrow("Old connection closed");
  await second;
  expect(output.push).not.toHaveBeenCalled();
  expect(output.sampleRate).not.toHaveBeenCalled();
  expect(outcomes()).toEqual([["stopped", ""], ["completed", permit.text]]);
});

it("retires an unconfirmed completion before reporting its error", async () => {
  const replay = new HistoryReplay(output);
  ack.mockRejectedValueOnce(new Error("No receipt"));
  await expect(replay.play(message)).rejects.toThrow("No receipt");
  expect(outcomes()).toEqual([["completed", permit.text], ["stopped", ""]]);
});

it("reuses the exact original after a fresh grant, including rate and completion", async () => {
  const recordings = new SpokenLines();
  const clip = recordings.capture(message, permit.text, "zh")!;
  clip.append(Uint8Array.of(1, 2));
  clip.append(Uint8Array.of(3, 4));
  clip.drained(22050);
  const replay = new HistoryReplay(output, recordings);
  output.playing = true;
  const playing = replay.play(message);
  await Promise.resolve();
  expect(grant).toHaveBeenCalledWith(message.runId, message.eventId);
  expect(speech).not.toHaveBeenCalled();
  expect(output.sampleRate).toHaveBeenCalledWith(22050);
  expect(output.push).toHaveBeenCalledWith(Uint8Array.of(1, 2, 3, 4));
  expect(ack).not.toHaveBeenCalled();
  output.playing = false;
  replay.drained();
  await playing;
  expect(outcomes()).toEqual([["completed", permit.text]]);
  grant.mockRejectedValueOnce(new Error("No ownership"));
  await expect(replay.play(message)).rejects.toThrow("No ownership");
  expect(output.push).toHaveBeenCalledOnce();
});

it("only reuses matching, completed replays and honors a changed authorized prefix", async () => {
  const replay = new HistoryReplay(output);
  speech.mockImplementation(async (_, options) => {
    options.onSampleRate?.(32000);
    options.onChunk(Uint8Array.of(5, 0));
  });
  await replay.play(message);
  await replay.play(message);
  expect(grant).toHaveBeenCalledTimes(2);
  expect(speech).toHaveBeenCalledOnce();
  grant.mockResolvedValueOnce({...permit,text:"Recorded"});
  await replay.play(message);
  expect(speech).toHaveBeenCalledTimes(2);
  expect(speech.mock.calls[1][0]).toBe("Recorded");
});

it.each(["你好呀，小夏——明天 08:05 见。", "……"])("uses the original replay text for the receipt, including silent captions: %s", async text => {
  const recordings = new SpokenLines();
  const replay = new HistoryReplay(output, recordings);
  grant.mockResolvedValueOnce({...permit, text});
  await replay.play({...message, text});
  expect(speech).toHaveBeenCalledWith(text, expect.objectContaining({lang:"zh", intent:{scene:"replay"}}));
  expect(outcomes()).toEqual([["completed", text]]);
  expect(output.push).not.toHaveBeenCalled();
  expect(recordings.find(message, text, "zh")).toBeUndefined();
});
