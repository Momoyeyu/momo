import {useEffect, useMemo, useState, useSyncExternalStore} from 'react';
import {getSettings, subscribe} from '../lib/store';

const selectedZone = () => getSettings().general.phoneTimeZone || '';

export function usePhoneTimeZone() {
  const selected = useSyncExternalStore(subscribe, selectedZone);
  return useMemo(() => {
    if (!selected) return '';
    try {
      new Intl.DateTimeFormat(undefined, {timeZone:selected});
      return selected;
    } catch {
      return '';
    }
  }, [selected]);
}

export function usePhoneNow(running: boolean, minutesOnly = false) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!running) return;
    // Only the home screen and built-ins use minute precision. Keep the
    // existing second-resolution Date for channel apps while they're visible.
    const interval = minutesOnly ? 60000 : 1000;
    let timer: number | undefined;
    const tick = () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const current = new Date();
      setNow(current);
      timer = window.setTimeout(tick, interval - current.getTime() % interval);
    };
    tick();
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [running, minutesOnly]);
  return now;
}

export function formatPhoneTime(now: Date, lang: string, timeZone: string) {
  return new Intl.DateTimeFormat(lang, {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: timeZone || undefined,
  }).format(now);
}
