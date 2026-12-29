import {describe,expect,it} from 'vitest';
import {tFor} from '../i18n';
import {deliveryKey, phoneStatusKey, platformName} from './socialDisplay';

describe('IM labels', () => {
  it.each(['zh','en','ja'] as const)('separates acknowledgement, failures and unconfirmed sends (%s)', lang => {
    const keys = ['accepted','failed','unsupported','unknown','cancelled','delivered'];
    const labels = keys.map(status => {
      const key = phoneStatusKey({direction:'out', status});
      const label = tFor(lang, key);
      expect(label).not.toBe(key);
      expect(label).not.toMatch(/已读|既読|\bread\b/i);
      return label;
    });
    expect(new Set(labels).size).toBe(keys.length);
    expect(deliveryKey('future.value')).toBe('social.delivery.unknown');
    expect(deliveryKey('')).toBe('social.delivery.unknown');
    expect(phoneStatusKey({direction:'in',status:'held_focus'})).toBe('phone.pending');
    expect(phoneStatusKey({direction:'in',status:'unsupported'})).toBe('social.delivery.unsupported');
    expect(platformName('test', key => tFor(lang,key),'Paperchat')).toBe('Paperchat');
  });
});
