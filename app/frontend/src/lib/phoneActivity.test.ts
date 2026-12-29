import {expect,it} from 'vitest';
import {phoneSource} from './phoneActivity';

it('uses the host turn source, distinguishing local presentation and virtual events',()=>{
  const turn = (source:string,toolSource?:string) => ({source,toolSource,runId:'r',phase:'thinking'});
  expect(phoneSource(null)).toBeUndefined();
  expect(phoneSource(turn('meeting'))).toBeUndefined();
  expect(phoneSource(turn('virtual','qq'))).toBeUndefined();
  for (const id of ['qq','feishu','text']) {
    expect(phoneSource(turn(id))).toBe(id);
    expect(phoneSource(turn('meeting',id))).toBe(id);
    expect(phoneSource(turn(id,'other'))).toBe(id);
  }
});
