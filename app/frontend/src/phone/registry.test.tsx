import {describe,it,expect} from 'vitest';
import {phoneApps,registerPhoneApp} from './registry';
import {autoPhone} from './visibility';
describe('platform phone',()=>{
 it('exists without apps, supports another app and disposes independently',()=>{
  expect(phoneApps()).toHaveLength(0);
  const dispose=registerPhoneApp({id:'synthetic',source:'test',icon:'T'});
  expect(phoneApps()[0]?.render).toBeUndefined();
  expect(()=>registerPhoneApp({id:'synthetic',source:'test',icon:'T'})).toThrow();
  dispose();expect(phoneApps()).toHaveLength(0);
 });
 it('only actual work opens it; focus and explicit close suppress auto',()=>{
  expect(autoPhone(false,false,false,false)).toBe(false);
  expect(autoPhone(false,false,true,false)).toBe(true);
  expect(autoPhone(false,true,true,false)).toBe(false);
  expect(autoPhone(false,false,true,true)).toBe(false);
  expect(autoPhone(true,false,false,true)).toBe(true);
 });
});

import {visibleApps} from './channelApps';

it('lists registered channels without replacing a built-in or running another plugin’s renderer', () => {
  const builtin = {id:'clock', labelKey:'phone.clock', icon:'clock'};
  const known = {id:'known', source:'known', icon:'bound'};
  const channel = (id:string, provider=id, enabled=true) => ({id,provider,enabled,name:provider,pending:0});
  const apps = visibleApps([builtin,known], [
    channel('clock'), channel('off','off',false), channel('third'), channel('third'), channel('known','wrong'),
  ]);
  expect(apps.map(app => app.id)).toEqual(['clock','third']);
  expect(apps[0]).toBe(builtin);
  expect(apps[1].followActivity).toBe(false);
  expect(apps[1].render).toBeTypeOf('function');
  expect(visibleApps([builtin,known],[channel('known')])).toEqual([builtin,known]);
});
