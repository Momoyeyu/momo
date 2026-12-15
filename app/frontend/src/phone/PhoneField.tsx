import {signature} from '../art/signal';

// The punched strip carries four bytes, one row for each bit value.
const perforations = Array.from(signature, (bit, index) => {
  const x = 7 + 48 * Math.floor(index / 8) + 5.5 * (index % 8);
  return <circle key={index} cx={x} cy={bit === '1' ? 178 : 185} r="1.95" />;
});

// The print crops 12% off the left. Her fingertip at (568,578) in the
// 1024 x 1536 plate lands at (100,126) in this 200-unit square.
const flight = 'M100 126c18 11 67 8 72-18 3-17-19-17-16-5 4 15 34 3 34-28 0-14-6-25-14-37';
const field = (
  <div className="phone-field" aria-hidden="true">
    <svg viewBox="0 0 200 200" fill="none">
      <g transform="rotate(-9 100 181)">
        <path fill="currentColor" d="M-9 173l35-.5 2 .7 36-.6 1 1 20-1 63 .5 32-.8 1 .8 28-.6v18l-77-.6-3 .8-48-.7-45 1-2-1-43 .8Z" />
        <g fill="var(--ink-base)">{perforations}</g>
        <path stroke="var(--ink-base)" opacity=".5" d="M51 178v7m48-7v7m48-7v7" />
      </g>
      <g strokeDasharray="5 4">
        <path d={flight} stroke="var(--ink-base)" strokeWidth="3" />
        <path d={flight} stroke="var(--ink-paper)" strokeWidth="1.4" />
      </g>
      <g className="phone-paper-plane" stroke="var(--ink-base)" strokeWidth="1.2" strokeLinejoin="round">
        <path d="m158 19 33-10-13 25-9-7-5 4 1-8z" fill="var(--ink-paper)" />
        <path d="m165 23 26-14-22 18-5 4z" fill="currentColor" />
      </g>
    </svg>
  </div>
);

export default function PhoneField() {
  return field;
}
