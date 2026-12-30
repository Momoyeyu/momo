// Only an unquoted, complete instruction can withdraw desktop assistance.
// Keep the patterns narrow: shared words like "stop", "点" and "操作" also
// name controls, describe tasks and occur inside double negatives.
const stops = [
  /^(?:请)?(?:先|立刻|马上|现在)?(?:停{1,3}|停下|停一下|停手|住手|停止(?:操作|控制|输入|协助|点击)?|取消(?:操作|指令)?)(?:吧)?$/u,
  /^(?:请)?(?:稍等|等一下|不对)?(?:先|现在)?(?:别|不要)(?:再)?(?:动|输入|操作|按|点(?:击)?)(?:(?:这|那)个|这里|那里|它|(?:删除|发送|确定|确认|提交|保存)(?:按钮)?)?(?:了)?$/u,
  /^(?:hey (?:momo )?)?(?:please )?(?:stop(?: it| clicking| typing)?(?: right now| now)?|cancel(?: that| it)?|hands off|(?:do not|don['’]t) (?:click|press)(?: (?:it|that|this|there|delete))?)(?: please)?$/iu,
  /^(?:もう|いったん|一旦|今すぐ|ちょっと)?(?:ストップ|中止(?:して)?|キャンセル|やめて|待って|(?:操作を)?止めて)(?:ください|下さい|くれる|ね)?$/u,
  /^(?:まだ|もう|今は)?(?:絶対に)?(?:クリックしないで|押さないで|触らないで)(?:ください)?$/u,
];

const pairs = new Map([
  ["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"], ['"', '"'], ["'", "'"], ["`", "`"],
]);
const mentionBefore = /(?:比如|例如|他说|她说|怎么说|意思是|翻译|例え(?:ば)?|たとえば|(?:the |a )?(?:word|phrase|sentence)|(?:she|he|you|i|they) said|translate|quote)$/iu;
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
  const parts = plain.split(/[,、。.!?;\n]+/u)
    .map(part => part.trim().replace(/\s+/gu, " ").replace(/^momo(?= |[\p{Script=Han}ぁ-ヿ]) */iu, ""))
    .filter(Boolean);
  // An acoustic comma after a prohibition can invert the meaning of
  // "don't, stop". Only bind adjacent clauses with an explicit negative
  // prefix. The joined phrase still has to match a complete stop pattern.
  const joined: string[] = [];
  for (const part of parts) {
    const last = joined.at(-1);
    if (last && /^(?:(?:please )?(?:do not|don['’]t|not|never)(?: ever)?|(?:请)?(?:先)?(?:不要|别)(?:再)?)$/iu.test(last)) {
      joined[joined.length - 1] = last + " " + part;
    } else joined.push(part);
  }
  return joined;
}

// Speech punctuation can omit the boundary between an action and a
// correction. Only split at a clear restart, never at an arbitrary suffix.
function withdrawal(part: string) {
  const compact = /[a-z]/i.test(part) && !/[\p{Script=Han}ぁ-ヿ]/u.test(part)
    ? part : part.replaceAll(" ", "");
  if (stops.some(pattern => pattern.test(compact))) return compact;
  const repair = compact.match(/(?:momo|稍等|不对|等一下|違う|いや|\b(?:no )?wait |\bno |\bactually )(.*)$/iu);
  if (!repair) return;
  const before = compact.slice(0, repair.index);
  if (before && (!/(?:点|按|删除|输入|发送|押|クリック|削除|\b(?:click|press|type|send|delete)\b)/iu.test(before) ||
    /(?:例如|比如|意思|他说|她说|输入文字|写下|翻译|と書|(?:say|type|write|word|sentence|example) )/iu.test(before))) return;
  const stop = repair[1].trim();
  return stops.some(pattern => pattern.test(stop)) ? stop : undefined;
}

export function isDesktopStop(text: string): boolean {
  const parts = clauses(text);
  return parts.some((part, index) => {
    const phrase = withdrawal(part);
    if (!phrase) return false;
    if (mentionBefore.test(parts[index - 1] ?? "") || mentionAfter.test(parts[index + 1] ?? "")) return false;
    // A switch to a read-only question is meaningful input. The previous
    // action was already stopped at onset. Never strip the negation here.
    if (/^先不要点击?$/u.test(phrase) && /^(?:只需|只)?(?:告诉我|指出|说明|说说)/u.test(parts[index + 1] ?? ""))
      return false;
    return true;
  });
}
