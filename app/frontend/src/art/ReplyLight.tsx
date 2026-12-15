import type {ChatStatus} from '../lib/types';
import {signature} from './signal';
import './reply.css';

const strip = Array.from(signature, (bit, i) => {
  const x = 5 + i * 6 + Math.floor(i / 8) * 3 + (i < 16 ? 0 : 30);
  return <circle key={i} cx={x} cy={bit === '1' ? 13 : 19} r="1.45"/>;
});
const marks = {
  idle: <path d="m108 16 8 6 10-14-21 5 4 4 9-5-7 6" fill="currentColor"/>,
  listening: <g className="reply-curl" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M110 20q-5-4 0-8m12 8q5-4 0-8M106 24q-9-8 0-16m20 16q9-8 0-16" strokeDasharray="24 6"/>
    <path d="M116 13v6" strokeWidth="3"/>
  </g>,
  thinking: <g fill="currentColor">{[108,116,124].map(x=><circle key={x} cx={x} cy="16" r="2.5"/>)}</g>,
  speaking: <path d="M105 7h21v15h-12l-6 5v-5h-3Z" fill="currentColor"/>,
  phone: <g className="reply-fold">
    <path d="M104 7h24v18h-24Z" fill="currentColor"/>
    <path d="m104 9 12 9 12-9" stroke="var(--ink-base)" fill="none" strokeWidth="2"/>
  </g>,
};

// There is no amplitude meter here. The perforations always spell "momo".
export default function ReplyLight({status}: {status: ChatStatus|'phone'}) {
  return <span className="reply-light" data-beat={status} aria-hidden="true">
    <svg viewBox="0 0 232 32" overflow="visible">
      <g fill="currentColor" opacity=".65">{strip}</g>
      <g className="reply-mark">{marks[status]}</g>
    </svg>
  </span>;
}
