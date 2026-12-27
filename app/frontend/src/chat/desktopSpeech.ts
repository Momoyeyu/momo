// Only an explicit clause in confirmed speech or submitted text can end
// assistance. Do not infer commands from homophones or unfinished prefixes.
const stops = [
  /^(?:请|立刻|马上)?(?:停{1,3}|停下|停一下|停手|住手|停止(?:操作|控制|输入|协助)?|取消(?:操作|指令)?|别动|别点(?:了)?|不要点击)$/u,
  /^(?:please )?(?:stop(?: now| it| clicking| typing)?|cancel(?: that| it)?|hands off|do not click|don['’]t click)(?: please)?$/iu,
  /^(?:ストップ|中止(?:して)?|キャンセル|やめて(?:ください)?|(?:操作を)?止めて(?:ください)?|クリックしないで)$/u,
];

export function isDesktopStop(text: string): boolean {
  const parts = text.normalize("NFKC").split(/[，,。.!！?？；;…]+/u);
  return parts.some(part => stops.some(pattern => pattern.test(part.trim().replace(/\s+/gu, " "))));
}
