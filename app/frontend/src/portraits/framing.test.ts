import {expect, it} from 'vitest';
import {composition, fullShot, PAGE_HEIGHT, PAGE_WIDTH} from './framing';

it('moves the full figure above the dialogue before sliding across it', () => {
  let x = 0, feet = 0;
  for (let height = 360; height <= 1440; height++) {
    const width = Math.round(height * 16 / 9);
    const {left, top, scale} = composition({width, height, pet:false, preview:false, closeUp:false});
    const center = left + PAGE_WIDTH * scale / 2;
    const bottom = top + PAGE_HEIGHT * scale;
    if (feet) {
      expect(Math.abs(center - x)).toBeLessThan(5);
      expect(Math.abs(bottom - feet)).toBeLessThan(2);
    }
    if (fullShot(height).center > 0) expect(bottom).toBeLessThanOrEqual(height - 210);
    else expect(left + 884 * scale).toBeLessThan(width * .32);
    x = center;
    feet = bottom;
  }
});
