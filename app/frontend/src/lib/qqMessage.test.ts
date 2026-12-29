import {describe, expect, it} from "vitest";
import {tFor} from "../i18n";
import {zh} from "../i18n/zh";
import {en} from "../i18n/en";
import {ja} from "../i18n/ja";
import {qqBubble, qqPreview, qqText} from "./qqMessage";

const translate = (key: string) => tFor("en", key);
const image = {id:"photo", mime:"image/gif", width:8, height:8};

describe("QQ display labels", () => {
  it("translates only structured labels, leaving player controls and filenames untouched", () => {
    const literal = "[QQ表情包] [回复引用 #8] {name} $& 🌙";
    expect(qqText(literal, undefined, translate)).toBe(literal);
    const parts = [{type:"quote"}, literal, {type:"file", detail:"文件 {name} $&.pdf"}];
    expect(qqText("legacy", parts, translate)).toBe("[Reply]" + literal + "[File: 文件 {name} $&.pdf]");
    expect(qqText("legacy", parts, key => tFor("ja",key))).toBe("[返信]" + literal + "[ファイル: 文件 {name} $&.pdf]");
    expect(qqText("legacy", [{type:"future"}], translate)).toBe("[Unknown message]");
    expect(qqPreview("", ["a".repeat(119), "🌙🌙"], translate)).toBe("a".repeat(119) + "🌙");
  });
  it("leaves a label when media is missing but never duplicates a rendered image or clip", () => {
    const m = {text:"", displayParts:[{type:"sticker"}, "Hello", {type:"audio"}]};
    expect(qqBubble(m,translate)).toBe("[Sticker]Hello[Voice message]");
    expect(qqBubble({...m,images:[image],voices:["clip"]},translate)).toBe("Hello");
    expect(qqBubble({...m,images:[{...image,unavailable:true}]},translate)).toBe("[Sticker]Hello[Voice message]");
    expect(qqBubble({...m,displayParts:[{type:"image"}],images:[image]},translate)).toBe("");
  });
  it("distinguishes a quoted photo or voice from the rendered outer attachments", () => {
    const displayParts=[{type:"image"},{type:"audio"},{type:"forward_record"},
      "\n› Sky · ",{type:"quoted_image"},"\n› Dawn · ",{type:"quoted_audio"}];
    const message={text:"",displayParts,images:[image],voices:["outer"]};
    expect(qqBubble(message,translate)).toBe("[Chat history]\n› Sky · [Image]\n› Dawn · [Voice message]");
    expect(qqBubble({...message,images:undefined},translate)).toContain("[Image][Chat history]");
    expect(qqText("",["[quoted_audio]"],translate)).toBe("[quoted_audio]");
  });
  it("has a short label in all three UI languages for every supported kind", () => {
    const kinds = Object.keys(zh.messageKind);
    for (const dictionary of [zh,en,ja]) {
      expect(Object.keys(dictionary.messageKind).sort()).toEqual([...kinds].sort());
      for (const label of Object.values(dictionary.messageKind)) expect(label.trim().length).toBeGreaterThan(0);
    }
    expect(qqText("", kinds.map(type=>({type})), translate)).not.toMatch(/[\p{Script=Han}]|qqMessage\./u);
  });
});
