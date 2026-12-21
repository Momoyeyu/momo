import {memo, type CSSProperties} from 'react';
import type {RoomPhase} from '../stage/roomTime';
import './room-air.css';
import {RoomPrints} from './ToolPerformance';

// Positions are registered to the 1672 × 941 room plate. Only the built-in
// background owns the paper lights. Neither speech nor text enter this layer.
const lamps = [[570, 87], [815, 100], [1089, 71], [1367, 84]];
const messages = lamps.map(([x, y], i) =>
  <g key={x} transform={'translate(' + x + ' ' + y + ')'}>
    <circle r="62" className="light-spill" fill="url(#room-paper-spill)"/>
    <path className="light-cut" d={i % 2
      ? 'M-30 -19H30V19H-30ZM-30 -19 0 4 30 -19'
      : 'M-13 19l-5 7 12-5C31 23 36 7 27-9S-12-28-23-13Q-38 5-13 19Z'} />
  </g>,
);
const dust = Array.from({length: 9}, (_, i) =>
  <i key={i} style={{
    left:(5 + i * 41 % 34) + '%',
    top:(19 + i * 97 % 42) + '%',
    width:(1.3 + (i % 3) * .7) + 'px',
    animationDelay:-i * 1.9 + 's',
    animationDuration:(13 + i % 6 * 1.9) + 's',
    '--breeze':(i % 7 - 1.5) * 6 + 'px',
  } as CSSProperties}/>,
);

function PaperLights() {
  return (
    <svg className="room-lights" viewBox="0 0 1672 941" preserveAspectRatio="xMidYMid slice" fill="none">
      <defs>
        <radialGradient id="room-paper-spill">
          <stop stopColor="currentColor" stopOpacity=".67"/>
          <stop offset="1" stopColor="currentColor" stopOpacity="0"/>
        </radialGradient>
      </defs>
      {messages}
      <circle className="desk-pool" cx="485" cy="438" r="110" fill="url(#room-paper-spill)"/>
      <g className="room-post">
        <path pathLength="100" className="post-thread"
          d="M570 87Q690 135 815 100T1089 71Q1200 105 1367 84"/>
        <g className="post-fold">
          <path d="M-15-10H15V10H-15Z" fill="currentColor" />
          <path d="M-15-10 0 2 15-10" stroke="var(--ink-base)" strokeWidth="2.5"/>
        </g>
      </g>
    </svg>
  );
}

export default memo(function RoomAir({phase, active}: {phase:RoomPhase; active:boolean}) {
  if (!active) return null;
  return (
    <>
      <div className="room-air" aria-hidden="true" data-low-light={phase === 'night' || phase === 'evening'}>
        <PaperLights/>
        <div className="room-dust">{dust}</div>
      </div>
      <RoomPrints/>
    </>
  );
});
