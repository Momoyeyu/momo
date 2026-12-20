import type { PerformanceCue } from "../stage/performanceTypes";
import { dwellMs, sentencePauseMs } from "./pacing";

/** Fit normal reactions into the existing reading interval. The next sentence
 * always wins if audio drains sooner. No extra timer for single-face lines. */
export function expressionHoldMs(
  cues: PerformanceCue[],
  length: number,
  speed: number,
) {
  let count = 0;
  for (const cue of cues) {
    if (cue && typeof cue === "object" && "expression" in cue) count++;
    if (count === 4) break;
  }
  if (count < 2) return 0;
  const available = dwellMs(speed, length) + sentencePauseMs(speed);
  return Math.min(290, Math.max(165, available / count));
}

/** Consume once at the subtitle cursor. Distinct expression anchors survive an
 * instant reveal. Other channels still receive one command per display step. */
export function dueCues(
  cues: PerformanceCue[],
  from: number,
  reveal: number,
  length: number,
) {
  let next = from;
  const faces: PerformanceCue[] = [];
  let motion: PerformanceCue | undefined;
  let music: PerformanceCue["music"];
  let mood: PerformanceCue["mood"];
  let last: PerformanceCue | undefined;

  while (next < cues.length) {
    const cue = cues[next];
    if (
      !cue ||
      !Number.isInteger(cue.offset) ||
      cue.offset < 0 ||
      cue.offset > length
    ) {
      next++;
      continue;
    }
    if (reveal < cue.offset) break;
    next++;
    last = cue;
    if (cue.music) music = cue.music;
    if (cue.mood) mood = cue.mood;
    if (cue.motion) motion = cue;
    if ("expression" in cue) {
      const face = {
        id: cue.id,
        offset: cue.offset,
        expression: cue.expression,
      };
      if (faces.at(-1)?.offset === cue.offset) faces.pop();
      faces.push(face);
    }
  }
  if (!last) return { next, cues: faces };
  if (!faces.length) faces.push({ id: last.id, offset: last.offset });
  if (motion) {
    const beat =
      faces.find((face) => face.offset >= motion.offset) ??
      faces[faces.length - 1];
    beat.motion = motion.motion;
  }
  if (music) faces[0].music = music;
  if (mood) faces[0].mood = mood;
  return { next, cues: faces };
}
