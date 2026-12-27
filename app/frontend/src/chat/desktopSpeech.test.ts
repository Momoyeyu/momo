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
