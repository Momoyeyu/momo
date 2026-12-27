// 三语字典的键必须完全一致，界面用到的键必须真的解析出文案。
//
// 为什么需要这条：i18n 是运行时取值 —— 删错一个键 tsc 不会报错、其它单测也发现不了。
// 曾经误删 settings.title（正则匹配过宽），界面直接把 "settings.title" 显示在工具条上，
// 是 E2E 才抓到的。这里在 unit 层把它拦住。
import { describe, expect, it } from "vitest";
import {readFileSync} from 'node:fs';

import type { QQRuntimeState } from "../services/qqRuntimeClient";

import { en } from "./en";
import { ja } from "./ja";
import { t, tFor } from "./index";
import { zh, type Dict } from "./zh";

function keyPaths(value: unknown, prefix = ""): string[] {
  if (value === null || typeof value !== "object") return [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
    keyPaths(v, prefix ? `${prefix}.${k}` : k),
  );
}

const DICTS = { zh, ja, en };

describe("三语字典", () => {
  it('names every real Minecraft skill in all three languages',()=>{
    const skills=JSON.parse(readFileSync(new URL('../../../plugin-host/src/minecraft-skills.json',import.meta.url),'utf8'));
    for(const [lang,dict] of Object.entries(DICTS)){
      const names:Record<string,string>=dict.minecraft.skill;
      for(const name of Object.keys(skills))expect(names[name],`${lang}: ${name}`).toBeTypeOf('string');
    }
  });
  it("三份字典的键集合完全一致（漏翻或删错键在这里红）", () => {
    const base = keyPaths(zh).sort();
    expect(keyPaths(ja).sort()).toEqual(base);
    expect(keyPaths(en).sort()).toEqual(base);
  });

  it("语音纠错说明保留发送范围、接收方、录音去向和费用", () => {
    const disclosures = {
      zh: ["识别文本", "候选词", "匹配的称呼", "对话模型", "不会发送录音", "可能计费"],
      en: ["transcript", "suggested spellings", "matching names", "chat model", "Audio stays local", "may cost extra"],
      ja: ["文字起こし", "候補", "呼び名", "会話モデル", "録音は送信しません", "追加料金"],
    };
    for (const lang of ["zh", "en", "ja"] as const) {
      for (const phrase of disclosures[lang]) {
        expect(DICTS[lang].settings.dictationCost, lang).toContain(phrase);
      }
    }
  });

  it("界面用到的关键键不会退化成 key 本身", () => {
    // 这几条是曾经出过问题的位置：工具条、backlog 标题、卡片操作
    const keys = ["settings.title", "backlog.title", "common.edit", "common.del", "social.login.title", "social.login.states.qr_pending", "social.login.errors.RESOURCE_UNAVAILABLE", "social.login.errors.LOCAL_AUTH_REQUIRED"];
    for (const [lang, dict] of Object.entries(DICTS)) {
      for (const key of keys) {
        const value = key
          .split(".")
          .reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], dict);
        expect(value, `${lang} 缺 ${key}`).toBeTypeOf("string");
        expect(value, `${lang} 的 ${key} 退化成了键名`).not.toBe(key);
      }
    }
  });

  it("every QQ login state has readable text in all three languages", () => {
    // The runtime status union makes a newly added untranslated state a type error.
    const states: Record<string, Record<QQRuntimeState["status"] | "loading", string>> = {
      zh: zh.social.login.states,
      en: en.social.login.states,
      ja: ja.social.login.states,
    };
    for (const [lang, translations] of Object.entries(states)) {
      for (const [status, text] of Object.entries(translations)) {
        expect(text.trim(), `${lang}: ${status}`).not.toBe("");
        expect(text, `${lang}: ${status}`).not.toBe(`social.login.states.${status}`);
      }
      expect(translations.preparing).not.toBeUndefined();
    }
  });

  it("t() 取到的就是字典里的值", () => {
    expect(t("settings.title")).toBe(zh.settings.title);
  });
});

const variables = (text: string) =>
  [...text.matchAll(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g)].map(match => match[1]).sort();

it("keeps named placeholders and accessible labels in every language", () => {
  const lookup = (dict: Dict, key: string) => key.split(".").reduce<unknown>(
    (value, field) => (value as Record<string, unknown>)[field], dict,
  ) as string;
  for (const [lang, dict] of Object.entries(DICTS)) {
    for (const key of keyPaths(zh)) {
      const text = lookup(dict, key);
      expect(text.trim(), lang + "." + key).not.toBe("");
      expect(variables(text), lang + "." + key).toEqual(variables(lookup(zh, key)));
    }
    expect(dict.common.detailsName).toContain("{name}");
    expect(dict.memory.pin.trim()).not.toBe("");
    expect(dict.chat.backlog).toEqual(dict.backlog.title);
    expect(dict.desktop.return).toEqual(dict.common.backChat);
    expect(dict.chat.voiceNeedCfg).toEqual(dict.backlog.replayNeedTts);
  }
});

it("keeps punctuation and placeholder-like text in names exactly as entered", () => {
  const name = "星 $& $' $` $$ {name}";
  for (const lang of ["zh", "en", "ja"] as const) {
    const expected = DICTS[lang].common.detailsName.split("{name}").join(name);
    expect(tFor(lang, "common.detailsName", { name })).toBe(expected);
    const permission = "App {action}";
    const action = "Open";
    const translated = DICTS[lang].desktopAccess.actionLabel;
    expect(tFor(lang, "desktopAccess.actionLabel", { permission, action }))
      .toBe(translated.replace("{action}", action).replace("{permission}", permission));
  }
  expect(t("common.detailsName", { name })).toContain(name);
});
