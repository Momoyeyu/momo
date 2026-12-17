import type { AvatarResource, Lang } from "../lib/types";
import { faces, gestures, isPortrait, type Face, type Gesture } from "./cast";

type Copy = Record<Face | Gesture, readonly [label: string, description: string, context: string]>;
const originals = { ...faces, ...gestures };
const translations: Record<Exclude<Lang, "zh">, Copy> = {
  en: {
    happy: ["Delighted", "Smiles with eyes closed and both hands raised", "Celebrations and funny stories"],
    curious: ["Listening", "Tilts her head and cups a hand to her ear", "Curiosity or a follow-up question"],
    surprised: ["Surprised", "Opens her eyes wide and spreads her hands", "Something genuinely unexpected"],
    shy: ["Shy", "Blushes, looks down and tucks her hair behind her ear", "Compliments and affectionate teasing"],
    pout: ["Pouting", "Crosses her arms and puffs out her cheeks", "Playful protest during a lighthearted moment"],
    concern: ["Concerned", "Stops smiling and holds a hand to her collar", "Comforting someone or listening to bad news"],
    "show-letter": ["Raise a letter", "Holds up a yellow envelope with a toothy grin", "Greeting or sharing a surprise. No letter is sent."],
    "open-journal": ["Open the journal", "Looks down at the page with pencil in hand", "Recalling a moment. No new memory is saved."],
    "hold-gamepad": ["Pick up a controller", "Holds a controller in both hands with a proud smile", "Talking about games or inviting someone to play. No game input is sent."],
  },
  ja: {
    happy: ["大喜び", "目を細めて笑い、両手を上げる", "お祝いや楽しい話を聞いたとき"],
    curious: ["耳を傾ける", "首をかしげて耳に手を当てる", "続きが気になるとき、もう少し尋ねたいとき"],
    surprised: ["びっくり", "目を丸くして両手を広げる", "本当に予想外のことが起きたとき"],
    shy: ["照れ笑い", "頬を染め、うつむいて髪を耳にかける", "褒められたり、親しげにからかわれたりしたとき"],
    pout: ["ふくれっ面", "腕を組んで少し頬をふくらませる", "気軽な会話で冗談まじりに抗議するとき"],
    concern: ["寄り添う", "笑みを消し、襟元にそっと手を添える", "相手を気遣ったり、つらい話に耳を傾けたりするとき"],
    "show-letter": ["手紙を掲げる", "黄色の封筒を見せ、八重歯をのぞかせる", "あいさつや驚きを分かち合うとき。実際には送信しない"],
    "open-journal": ["手帳を開く", "手帳に目を落とし、鉛筆の先を紙に当てる", "思い出を振り返るとき。記憶の保存は伴わない"],
    "hold-gamepad": ["コントローラーを持つ", "コントローラーを両手で持ち、得意げに笑う", "ゲームの話や遊びに誘うとき。ゲームの操作は伴わない"],
  },
};

/** Localize only unedited fields. The stored profile and imported models stay untouched. */
export function localizedResource(id: string, resource: AvatarResource, language: Lang): AvatarResource {
  if ((language !== "en" && language !== "ja") || !isPortrait(id) || !Object.hasOwn(originals, resource.name)) return resource;
  const name = resource.name as keyof Copy;
  const local = { ...resource };
  (["label", "desc", "context"] as const).forEach((key, i) => {
    if (resource[key] === originals[name][i]) local[key] = translations[language][name][i];
  });
  return local;
}
