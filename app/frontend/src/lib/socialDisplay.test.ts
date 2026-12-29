import {describe,expect,it} from 'vitest';
import {tFor} from '../i18n';
import {channelName, deliveryKey, phoneStatusKey, platformName, slotName} from './socialDisplay';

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


it('keeps masked account labels consistent when other slots disconnect', () => {
  const t = (key:string, args?:Record<string,string>) => tFor('en',key,args);
  const slots = [1,2,3].map(slotNumber => ({
    slotNumber,accountLabel:'••••bot',provider:'feishu',name:'飞书',pending:0,enabled:slotNumber!==1,
    id:'opaque-route-'+slotNumber,accountId:'hidden-'+slotNumber,
  }));
  for (const visible of [slots,slots.slice(1),slots.slice(1).reverse()]) {
    expect(channelName(slots[1],visible,t)).toBe('Feishu 2 · ••••bot');
    expect(channelName(slots[2],visible,t)).toBe('Feishu 3 · ••••bot');
    expect(slotName(slots[2],t)).toBe('Account 3 · ••••bot');
  }
  expect(slotName({...slots[0],accountLabel:'unexpected-unmasked-id'},t)).toBe('Account 1 · ••••');
});
