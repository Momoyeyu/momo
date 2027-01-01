/** Only a listening cue during a rendered statement is ambiguous. An idle
 * answer, a question, a correction and a direct stop take their usual path. */
export function listeningCue(text: string, line: string): boolean {
  const target = line.normalize("NFKC").trim();
  if (!target || target.includes("?") ||
      /(?:吗|嗎|么|怎么样|要不要|好不好|行不行|对不对|ですか|ますか|いいかな|いいかい)[。.!…」』”"]*$/u.test(target))
    return false;
  const word = text.normalize("NFKC").trim().replace(/[。.!…]+$/u, "").trim();
  // A short interjection can acquire a space or comma in transcription.
  // Match the entire utterance so a following correction is never lost.
  return /^(?:嗯(?:[,、 ]*嗯){0,2}|哦{1,2}|唔|嗯哼|うん(?:[,、 ]*うん)?|はい|yeah|uh[ -]?huh|aha|mm+|m+[ -]?h+m+)$/iu.test(word);
}
