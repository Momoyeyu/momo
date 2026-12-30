import {expect, it} from "vitest";
import {RecentSpellings} from "./recentSpellings";

it.each([1,2,3,4])("remembers player-entered term casing at a distance of %i turns", distance => {
  const lexicon = new RecentSpellings();
  lexicon.advance("我在写 OpenDeck 和 Moonlit 游戏。");
  for (let i=1; i<distance; i++) lexicon.advance();
  const source = "嗯，先别开 opendeck，和 moonlit 没关系。";
  expect(lexicon.apply(source)).toBe(distance < 4 ? "嗯，先别开 OpenDeck，和 Moonlit 没关系。" : source);
});

it.each([
  ["We use WaveBench", "not wavebench, I mean wavebench", "not wavebench, I mean WaveBench"],
  ["我选择 BrightPages", "不是 brightpages，我是说 brightpages。", "不是 brightpages，我是说 BrightPages。"],
  ["ゲームは MoonDeck", "moondeck じゃなくて、moondeck を見て。", "moondeck じゃなくて、MoonDeck を見て。"],
  ["我的角色叫 Starlet", "嗯".repeat(260)+"，starlet 的表情好可爱。", "嗯".repeat(260)+"，Starlet 的表情好可爱。"],
  ["NovaKit", "Nova kit", "Nova kit"],
  ["New Flight", "new flight", "new flight"],
  ["使用 PaperMoon", "paperMoon 是什么意思？", "paperMoon 是什么意思？"],
  ["我叫 Lily", "lily", "Lily"],
  ["我叫小雨", "小鱼", "小鱼"],
])("edits only exact lower-case matches in the current, unrejected span (%s)", (typed, speech, expected) => {
  const lexicon = new RecentSpellings();
  lexicon.advance(typed);
  expect(lexicon.apply(speech)).toBe(expected);
});

it.each([
  "‘opendeck’", 'type "opendeck"', "grep opendeck.js", "file@opendeck.local", "https://opendeck.dev",
  "Don't submit opendeck.exe", "请输入 opendeck", "我的账号是 opendeck", "Open opendeck_2",
  "path/to/opendeck", "「opendeck」", "OP_ENDECK", "opendeck42", "API key opendeck", "opendeck不对，换一个。",
])("does not edit literal or rejected text (%s)", phrase => {
  const lexicon = new RecentSpellings();
  lexicon.advance("我喜欢 OpenDeck");
  expect(lexicon.apply(phrase)).toBe(phrase);
});

it("does not resolve conflicting capitalization, forge new content or retain forgotten terms", () => {
  const lexicon = new RecentSpellings();
  lexicon.advance("我用过 OpenDeck 和 SoundShelf，注册邮箱是 name@Nova.com。");
  lexicon.advance("试试 Opendeck");
  expect(lexicon.apply("opendeck nova soundshelf")).toBe("opendeck nova SoundShelf");
  lexicon.clear();
  expect(lexicon.apply("opendeck nova soundshelf")).toBe("opendeck nova soundshelf");
});

it.each([
  "他们说“可以，OpenDeck，继续”。", "输入 OpenDeck", "密码 OpenDeck", "https://OpenDeck.net",
  "foo@OpenDeck.net", "not OpenDeck, I mean something else", "OpenDeck.json", "OpenDeck-12",
  "OpenDeck_" , "the word Opendeck alone", "你".repeat(1020) + "OpenDeck",
])("keeps sensitive, ambiguous and overlong sources out of context (%s)", source => {
  const terms = new RecentSpellings();
  terms.advance(source);
  expect(terms.apply("opendeck")).toBe("opendeck");
});
