// Context for finalized local speech only. Never serialize it or give it to the
// correction model. A term can change case, never spelling, spacing or intent.
const word = /[A-Za-z]{3,32}/g;
const identifier = /[A-Za-z0-9_]/;
const quoted = /[“”"‘’「」『』\x60<>]|'[^']*'/u;
const literal = /[\\/@{}]|\w[.:_-]\w|(?:账号|帳號|密码|密钥|用户名|原样|输入|逐字|口令|代码|文件名|写入|验证码|拼写为|パスワード|名前を入力|ユーザー名|アカウント|そのまま)|\b(?:type|key|account|login|password|secret|code|username|filename|verbatim|token)\b/iu;
const correction = /(?:不对|我是说|我的意思是|说错了|不是.{0,18}?[，,、]是|じゃなくて|違う|言い直すと|\b(?:I mean|rather than|no[, ]+wait)\b)/giu;
const introduced = /(?:名字是|叫(?:作|做)?|名为|名前は|\b(?:called|named|name is))\s*$/iu;
const label = /^\s*(?:游戏|模组|插件|シリーズ|ゲーム|さん|ちゃん)/u;

function isolated(text: string, start: number, length: number) {
  return !identifier.test(text[start - 1] ?? "") && !identifier.test(text[start + length] ?? "");
}

type Terms = Map<string, string | null>;

function spellings(typed: string): Terms {
  const terms: Terms = new Map();
  if (!typed || typed.length > 1024 || quoted.test(typed) || typed.match(correction)) return terms;
  for (const span of typed.split(/[，,。！？!?;；\n]/u)) {
    if (literal.test(span)) continue;
    for (const {0: token, index} of span.matchAll(word)) {
      if (!isolated(span, index, token.length) || !/[A-Z]/.test(token) || !/[a-z]/.test(token)) continue;
      const named = /[a-z][A-Z]/.test(token) || introduced.test(span.slice(0, index)) ||
        label.test(span.slice(index + token.length));
      const key = token.toLowerCase();
      // Plain sentence capitalization alone cannot teach or disambiguate a name.
      const prior = terms.get(key);
      terms.set(key, named && (prior === undefined || prior === token) ? token : null);
      if (terms.size >= 8) return terms;
    }
  }
  return terms;
}

export class RecentSpellings {
  private readonly turns: Terms[] = [];

  clear() { this.turns.length = 0; }

  advance(typed = "") {
    this.turns.push(spellings(typed));
    if (this.turns.length > 3) this.turns.shift();
  }

  apply(transcript: string): string {
    if (!this.turns.length || transcript.length > 4096 || quoted.test(transcript) || literal.test(transcript))
      return transcript;
    let start = 0;
    for (const match of transcript.matchAll(correction)) start = match.index + match[0].length;
    return transcript.replace(word, (token: string, index: number) => {
      if (index < start || !isolated(transcript, index, token.length)) return token;
      let name: string | undefined;
      for (const terms of this.turns) {
        const match = terms.get(token);
        if (match === undefined) continue;
        if (!match || (name && name !== match)) return token;
        name = match;
      }
      return name ?? token;
    });
  }
}
