import {useEffect, useState, useSyncExternalStore} from 'react';
import {getState, subscribe} from '../lib/store';
import {charsPerSec} from '../chat/pacing';
import type {PhoneDraft} from '../services/phoneClient';

const motion = () => matchMedia('(prefers-reduced-motion: reduce)');
const reducedMotion = () => motion().matches;
function subscribeMotion(onChange: () => void) {
 const query = motion();
 query.addEventListener('change', onChange);
 return () => query.removeEventListener('change', onChange);
}

const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
export function usePhoneTyping(draft: PhoneDraft | null | undefined, identity: string) {
 const speed = useSyncExternalStore(subscribe, () => getState().settings.general.textSpeed);
 const reduced = useSyncExternalStore(subscribeMotion, reducedMotion);
 const key = draft ? JSON.stringify([identity, draft.segmentId]) : '';
 const target = draft?.text ?? '';
 const [display, setDisplay] = useState({key: '', text: ''});
 const immediate = reduced || charsPerSec(speed) === Infinity;
 useEffect(() => {
  if (!key || immediate) return;
  const glyphs = Array.from(segmenter.segment(target), part => part.segment);
  const limit = Math.max(1, Math.round(charsPerSec(speed) * .04));
  const tick = setInterval(() => setDisplay(old => {
   const start = old.key === key && target.startsWith(old.text)
    ? Array.from(segmenter.segment(old.text)).length : 0;
   const text = glyphs.slice(0, start + limit).join('');
   if (text === target) clearInterval(tick);
   return {key, text};
  }), 40);
  return () => clearInterval(tick);
 }, [key, target, speed, immediate]);
 if (immediate) return target;
 return key && display.key === key && target.startsWith(display.text) ? display.text : '';
}
