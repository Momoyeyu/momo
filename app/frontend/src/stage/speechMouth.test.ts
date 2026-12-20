import { expect, it } from 'vitest';
import { SpeechMouth } from './speechMouth';
it('releases the channel after audio, including silent phonemes and repeat stop events', () => {
  const mouth = new SpeechMouth();
  expect(mouth.sample(0).weight).toBe(0);
  mouth.set(0, true, 10); expect(mouth.sample(10)).toEqual({ value: 0, weight: 1 });
  mouth.set(0.7, true, 20); expect(mouth.sample(20).value).toBe(0.7);
  expect(mouth.releaseDeadline(20)).toBe(Infinity);
  mouth.set(0, false, 30);
  expect(mouth.sample(30).weight).toBe(1);
  expect(mouth.releaseDeadline(30)).toBe(180);
  mouth.set(0, false, 60);
  expect(mouth.releaseDeadline(60)).toBe(180);
  expect(mouth.sample(105).weight).toBe(0.5);
  expect(mouth.releaseDeadline(180)).toBe(Infinity);
  expect(mouth.sample(181).weight).toBe(0);
});

it('drops a pending release when speech resumes or the scene is cleared', () => {
  const mouth = new SpeechMouth();
  mouth.set(1, true, 1);
  mouth.set(0, false, 20);
  mouth.set(.8, true, 30);
  expect(mouth.releaseDeadline(30)).toBe(Infinity);
  expect(mouth.sample(171).value).toBe(.8);
  mouth.set(0, false, 180);
  mouth.clear();
  expect(mouth.releaseDeadline(180)).toBe(Infinity);
  expect(mouth.sample(180).weight).toBe(0);
});
