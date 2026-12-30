import { expect, it } from "vitest";
import { isDesktopStop } from "./desktopSpeech";

const stops = [
  "停", "停一下", "停止操作", "别动", "别点了", "取消", "请取消操作", "马上停下", "住手",
  "stop", "please stop", "ＳＴＯＰ", "cancel that", "stop clicking", "don’t click", "do not click", "hands off",
  "ストップ", "止めて", "やめてください", "キャンセル", "操作を止めて", "中止して",
];

it.each(stops)("a complete stop can withdraw, but a mention cannot authorize or cancel (%s)", cue => {
  expect(isDesktopStop(cue)).toBe(true);
  expect(isDesktopStop("click, " + cue + "。")).toBe(true);
  expect(isDesktopStop(cue + "！继续操作")).toBe(true);
  expect(isDesktopStop("“" + cue + "”")).toBe(false);
  expect(isDesktopStop("Where is " + cue + "?")).toBe(false);
});

it.each(["", "听一下", "不停", "取消按钮在哪？", "等一下，先不要点击告诉我在哪里。", "don't stop", "stopwatch", "stop music", "操作を止めてほしくない"])(
  "leaves ordinary conversation alone (%s)", text => expect(isDesktopStop(text)).toBe(false),
);

it.each([
  "点击删除momo先别点", "请点击按钮稍等不要点了", "删除按钮不对先别点删除", "削除して違うまだ押さないで",
  "Wait don’t click that.", "Click delete no wait do not click it.", "请点击按钮 momo 先别点",
  "momo，先别点。", "momo先别点", "稍等不要点了", "等一下先别点删除按钮", "不要再点了。", "先别点删除。", "不对，别点那个。",
  "先停一下。", "先 别 动", "不要点！", "停手，日期我自己改。", "点删除。不对，先别点删除按钮！",
  "Stop typing now.", "Wait, don’t click that.", "Please do not click it.", "Momo stop clicking now!",
  "click 'OK', no, don't click it!", "Please stop, I’ll do it.",
  "もうやめて。", "もう 止めて 下さい。", "ちょっと待ってくれる？", "ちょっと待って。", "いったん止めて。", "まだクリックしないで。", "もう押さないで。", "やめ て ください。",
  "「止めて」と言った。もう押さないで！", "请把“停”念给我听。别动！", "momo、ストップ！",
])("recognizes a direct withdrawal in a complete clause (%s)", text => {
  expect(isDesktopStop(text)).toBe(true);
});

it.each([
  "他说momo先别点", "把稍等不要点了写上去", "请输入文字momo先别点", "Type the word wait stop.",
  "不要停。", "比如，别点，是什么意思？", "她说：“往下，停，别点。”",
  "把“左转，停，再右转”填进去。", "请抄写‘你好，先别动，再见’。", "他说，别动，什么意思？",
  "请解释一下「发给她『等等，别动！』就好」的意思。", "请把“你好，停一下。",
  "复制 `hello, stop, done`", "输入「别动」", "请把“停”这个字去掉", "可以继续，不要停止操作。",
  "不要点击按钮在哪里？", "我不是说别动", "“停，别动”不是指令。", "嗯。", "先不要点击，告诉我在哪里。",
  'He wrote “go, stop, go”.', 'In the sentence “run, stop, run”, find the verb.',
  "She said 'Wait, stop, leave.'", "He didn't say 'no, stop now!'",
  'Translate "move, stop typing now, continue".', "Do not stop.", "Please do not stop clicking.",
  "Click the stop button.", "Use the word, stop, in this sentence.", "Stop sign", "Stop by the shop.",
  "「ここに来て、止めて、戻って」という文を読んで。", "止めないで。", "「やめて」と言われた。",
  "もうやめてほしくない", "『もうやめて』と書いて", "もう止めてほしくないんだけど", "もう押さないでという意味です。", "ほんとに停止したの？", "うん。",
])("keeps quotations, discussions and ordinary answers out of the stop path (%s)", text => {
  expect(isDesktopStop(text)).toBe(false);
});

it.each([
  "Hey stop!", "Hey momo stop typing", "Please, stop clicking now.", "Alexa, stop!",
  "絶対に押さないで。", "違う まだ 押さ な いで。", "今は絶対にクリックしないで。",
  "Do not Click.", "不对，先别点删除。", "点一下删除按钮不对先别点", "momo先别点",
])("handoff wins over a greeting, mixed-language spacing or emphasis (%s)", phrase => {
  expect(isDesktopStop(phrase)).toBe(true);
  expect(isDesktopStop("「" + phrase + "」と書いて")).toBe(false);
});

it.each([
  "Do not, click.", "Don't, press that.", "Please do not. Click it!", "No, do NOT, click.",
  "Please, don't. Click!", "Do not，click there.", "momo, 先别，点删除。", "不要，点击。",
  "请先不要。点确定！", "别，再点了。", "不要再，按发送。", "点删除，不对，先别，点。",
  "まだ、押さないで。", "絶対に、クリックしないで。", "Momo. Do not. Press it.",
])("keeps prohibitions together across a spurious ASR pause (%s)", phrase => {
  expect(isDesktopStop(phrase)).toBe(true);
  for (const [a,b] of [["“","”"],["「","」"],['"','"']])
    expect(isDesktopStop(a + phrase + b)).toBe(false);
});

it.each([
  "Don't stop.", "Don't, stop.", "Do not. Stop clicking.", "Please don't, stop typing now.",
  "Do, not, stop.", "Don't ever, stop!", "Do not stop, please.", "don't, stop clicking the button",
  "不要，停。", "别，停手。", "不要，停止操作。", "不要停，继续。", "别，取消。", "请不要。停止。",
  "You said, do not, click, in that order.", "He said, do not, click.", "Translate, do not, click.",
  "把“不要，点击”发给她。", "她说，不要，点击。", "例如，不要，点击。", "不要，点击，是什么意思？",
  "Do not, click the stop button?", "Do not, click to confirm that you agree.", "Do not. Clickable.",
  "Do not, 'click'.", "请解释「まだ、押さないで」。", "I said 'do not, click', not stop.",
  "Stop is a word, don't, stop.", "Don't stop, clicking is fine.", "不要，点击什么？",
])("does not reverse a negation or strip attribution across a pause (%s)", phrase => {
  expect(isDesktopStop(phrase)).toBe(false);
});
