// Only an unquoted, complete instruction can withdraw desktop assistance.
// Keep the patterns narrow: shared words like "stop", "点" and "操作" also
// name controls, describe tasks and occur inside double negatives.
const stops = [
  /^(?:请)?(?:先|立刻|马上|现在)?(?:停{1,3}|停下|停一下|停手|住手|停止(?:操作|控制|输入|协助|点击)?|取消(?:操作|指令)?)(?:吧)?$/u,
  /^(?:请)?(?:先|现在)?(?:别|不要)(?:再)?(?:动|输入|操作|按|点(?:击)?)(?:(?:这|那)个|这里|那里|它|(?:删除|发送|确定|确认|提交|保存)(?:按钮)?)?(?:了)?$/u,
  /^(?:please )?(?:stop(?: it| clicking| typing)?(?: right now| now)?|cancel(?: that| it)?|hands off|(?:do not|don['’]t) (?:click|press)(?: (?:it|that|this|there|delete))?)(?: please)?$/iu,
  /^(?:もう|いったん|一旦|今すぐ|ちょっと)?(?:ストップ|中止(?:して)?|キャンセル|やめて|待って|(?:操作を)?止めて)(?:ください|下さい|くれる|ね)?$/u,
  /^(?:まだ|もう|今は)?(?:クリックしないで|押さないで|触らないで)(?:ください)?$/u,
];

const pairs = new Map([
  ["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"], ['"', '"'], ["'", "'"], ["`", "`"],
]);
const mentionBefore = /(?:比如|例如|他说|她说|怎么说|意思是|翻译|例え(?:ば)?|たとえば|(?:the |a )?(?:word|phrase|sentence)|(?:she|he) said)$/iu;
const mentionAfter = /^(?:(?:是)?什么意思|是什么意思|怎么翻译|怎么写|という意味|in (?:a|this) sentence|what does (?:it|that) mean)/iu;

function clauses(text: string) {
  // Split outside quotes only, including incomplete dictation and nested
  // quotes. Keep a placeholder so removing a quotation cannot form a command.
  const normalized = text.normalize("NFKC");
  const quotes: string[] = [];
  let plain = "";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    const apostrophe = (ch === "'" || ch === "’") &&
      /[a-z]/i.test(normalized[i - 1] ?? "") && /[a-z]/i.test(normalized[i + 1] ?? "");
    if (!apostrophe && ch === quotes.at(-1)) {
      quotes.pop();
    } else if (!apostrophe && pairs.has(ch)) {
      if (!quotes.length) plain += "□";
      quotes.push(pairs.get(ch)!);
    } else if (!quotes.length) plain += ch;
  }
  return plain.split(/[,、。.!?;\n]+/u)
    .map(part => part.trim().replace(/\s+/gu, " ").replace(/^momo(?= |[\p{Script=Han}ぁ-ヿ]) */iu, ""))
    .filter(Boolean);
}

export function isDesktopStop(text: string): boolean {
  const parts = clauses(text);
  return parts.some((part, index) => {
    const phrase = /[a-z]/i.test(part) ? part : part.replaceAll(" ", "");
    if (!stops.some(pattern => pattern.test(phrase))) return false;
    if (mentionBefore.test(parts[index - 1] ?? "") || mentionAfter.test(parts[index + 1] ?? "")) return false;
    // A switch to a read-only question is meaningful input. The previous
    // action was already stopped at onset. Never strip the negation here.
    if (/^先不要点击?$/u.test(phrase) && /^(?:只需|只)?(?:告诉我|指出|说明|说说)/u.test(parts[index + 1] ?? ""))
      return false;
    return true;
  });
}
