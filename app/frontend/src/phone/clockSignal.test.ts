import {expect, it} from 'vitest';
import {clockSignal} from './clockSignal';

it('splits the displayed wall time into a 24-hour code and a 12-hour dial', () => {
  expect(clockSignal('21:10')).toEqual({
    minuteAngle: 60, hourAngle: 275, arrivalAngle: 275, hourBits: '10101', minuteBits: '001010',
  });
  expect(clockSignal('10:10').hourAngle).toBe(305);
  expect(clockSignal('00:00').arrivalAngle).toBe(360);
});

it('reaches the hour marker across twelve and preserves every displayed minute in binary', () => {
  for (let hour = 0; hour < 24; hour++) {
    for (let minute = 0; minute < 60; minute++) {
      const signal = clockSignal([hour, minute].map(value => String(value).padStart(2, '0')).join(':'));
      expect(signal.arrivalAngle % 360).toBe(signal.hourAngle);
      expect(signal.arrivalAngle - signal.minuteAngle).toBeGreaterThanOrEqual(45);
      expect(parseInt(signal.hourBits + signal.minuteBits, 2)).toBe(hour * 64 + minute);
    }
  }
});
