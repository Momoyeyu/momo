import {ambient} from "../audio/ambient";
import {Button as UiButton} from "@momoyeyu/momo-ui";
import {useEffect, useState, type CSSProperties} from 'react';
import {ClockFace} from '@momoyeyu/momo-ui';
import {useT} from '../i18n';
import {clockSignal} from './clockSignal';

const echoDuration = 2400;
// Minute pinholes and twelve short dry-brush strokes, stamped once.
const dialMarks = (
  <g className="phone-dial-marks" stroke="currentColor">
    <circle cx="100" cy="100" r="89" strokeWidth="2.5" pathLength="60"
      strokeDasharray=".06 .94" strokeDashoffset=".03" strokeLinecap="round" />
    {Array.from({length: 12}, (_, index) => (
      <path key={index} transform={`rotate(${index * 30} 100 100)`}
        fill="currentColor" stroke="none" d={index % 3 ? 'M99 6h2l-.5 10-2-.5Z' : 'M97 4l5 1-1 14-4-2Z'} />
    ))}
  </g>
);
const comet = (
  <g fill="currentColor">
    <path d="M100 18l-14 2 4 2 10 .5Zm-19 3-8 2 .5 1 7-1Zm-13 4-5 2 5-1Z" />
    <circle cx="100" cy="20" r="8" opacity=".22" />
    <circle cx="100" cy="20" r="4" />
  </g>
);

export default function ClockDial({time, dateTime, date}: {time: string; dateTime: string; date: string}) {
  const t = useT();
  const [play, setPlay] = useState(0);
  const signal = clockSignal(time);

  useEffect(() => {
    if (!play) return;
    const reset = () => setPlay(0);
    const timer = window.setTimeout(reset, echoDuration);
    document.addEventListener('visibilitychange', reset);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', reset);
    };
  }, [play]);

  return (
    <div className="phone-dial">
      <ClockFace time={time} dateTime={dateTime} date={date} />
      <UiButton variant="bare" type="button" className="phone-dial-trigger" aria-label={t('phone.echoClock')}
        onClick={() => {
          setPlay(value => value + 1);
          ambient.sound("clock");
        }}>
        <svg viewBox="0 0 200 200" fill="none" aria-hidden="true">
          {dialMarks}
          <g className="phone-minute" transform={`rotate(${signal.minuteAngle} 100 100)`}>
            <path d="M93 6l15-2-2 11-6 6-6-5Z" fill="currentColor" stroke="var(--ink-base)" strokeWidth="2" />
          </g>
          <g className="phone-hour" transform={`rotate(${signal.hourAngle} 100 100)`}>
            <circle cx="100" cy="28" r="6.5" fill="currentColor" />
            <circle cx="101" cy="27" r="2.2" fill="var(--ink-base)" />
          </g>
          {play > 0 && (
            <g key={play} className="phone-dial-echo" style={{
              '--echo-start': `${signal.minuteAngle}deg`,
              '--echo-end': `${signal.arrivalAngle}deg`,
              '--echo-duration': `${echoDuration}ms`,
            } as CSSProperties}>
              <text className="phone-minute" x="100" y="149">{signal.minuteBits}</text>
              <text className="phone-hour" x="100" y="59">{signal.hourBits}</text>
              <g className="phone-comet phone-minute">{comet}</g>
              <g className="phone-comet phone-hour"><g transform="translate(200 0) scale(-1 1)">{comet}</g></g>
            </g>
          )}
        </svg>
      </UiButton>
      <span className="phone-echo-status" role="status">{play > 0 && t('phone.echoClockResult')}</span>
    </div>
  );
}
