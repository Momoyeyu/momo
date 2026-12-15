import type { AvatarMeta, AvatarResources } from "../lib/types";

export const PORTRAITS = ["momo-k1", "momo-k2"] as const;
export type PortraitId = typeof PORTRAITS[number];
export const DEFAULT_AVATAR = PORTRAITS[0];

export function isPortrait(id: string): id is PortraitId {
  return PORTRAITS.some(entry => entry === id);
}

// The stage resolves only installed plates. A profile can edit descriptions,
// never the source of an image or the name of an action on this list.
export const faces = {
  happy: ["笑开了", "弯起眼睛，笑着举起双手", "庆祝、听到趣事"],
  curious: ["侧耳", "偏过头，手拢在耳边", "想听下去、好奇地追问"],
  surprised: ["意外", "睁大双眼，双手摊开", "真的出乎意料"],
  shy: ["害羞", "红着脸，低头把头发别在耳后", "被夸奖、亲昵的玩笑"],
  pout: ["不服气", "抱着胳膊，微微鼓起脸颊", "小小抗议、打趣，避开严肃场合"],
  concern: ["陪伴", "收起笑容，一手轻放在领口", "担心、安慰，认真倾听坏消息"],
} as const;

export const gestures = {
  "show-letter": ["举起信封", "举起一封小黄信，露出虎牙", "问候、分享惊喜，不表示实际发信", 2.7],
  "open-journal": ["翻开手记", "低头看手记，笔尖落在纸上", "回忆往事，不表示记忆已保存", 3.2],
  "hold-gamepad": ["拿起手柄", "双手拿着手柄，笑得有些得意", "聊游戏、约人一起玩，不表示执行操作", 3],
} as const;

export type Face = keyof typeof faces;
export type Gesture = keyof typeof gestures;
export type Plate = "listen" | "ear" | "letter" | "notes" | "play" | "happy" | "shy" | "pout" | "surprised" | "quiet";
export const facePlate: Record<Face, Plate> = {
  happy: "happy", curious: "ear", surprised: "surprised", shy: "shy", pout: "pout", concern: "quiet",
};
export const gesturePlate: Record<Gesture, Plate> = {
  "show-letter": "letter", "open-journal": "notes", "hold-gamepad": "play",
};

export function portraitUrl(id: PortraitId, plate: Plate | "thumb") {
  return "/portraits/" + id.slice(-2) + "/" + plate + ".webp";
}

function catalog(old?: AvatarResources): AvatarResources {
  const entries = (kind: keyof AvatarResources, defaults: typeof faces | typeof gestures) =>
    Object.entries(defaults).map(([name, [label, desc, context]]) => {
      const saved = old?.[kind]?.find(item => item.name === name);
      return { name, label, desc, context, ...saved };
    });
  return { expressions: entries("expressions", faces), motions: entries("motions", gestures) };
}

export function installedPortrait(id: PortraitId): AvatarMeta {
  return {
    id, name: "momo · " + id.slice(-2).toUpperCase(), builtin: true, fileName: "",
    manifest: portraitUrl(id, "listen"), size: 0, addedAt: "", resources: { expressions: [], motions: [] },
  };
}

export function portraitMeta(id: PortraitId, saved?: AvatarResources): AvatarMeta {
  return { ...installedPortrait(id), resources: catalog(saved) };
}
