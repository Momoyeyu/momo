import {readFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {webRequest} from '../../../contracts/commands';
import type {IMAccount, IMProvider, IMRecord} from '../../../contracts/im';
import {botRecords, changeBot, closeUnknown, IMError, imErrorKey} from './imClient';
import {runtimeFetch} from './runtime';
import {settingsForMod} from './socialClient';

vi.mock('./runtime', () => ({runtimeFetch:vi.fn()}));
const send = vi.mocked(runtimeFetch);
const {social:{providers:[bot], accounts:[account]}, records:{records}}: {
  social:{providers:IMProvider[]; accounts:IMAccount[]}; records:{records:IMRecord[]};
} = JSON.parse(readFileSync(new URL('../../../contracts/im.mock.json',import.meta.url),'utf8'));
const text:IMProvider = {...bot,id:'text',modId:'test.text',pluginId:'test-text',name:'Text',
  auth:'none',fields:['selfId','ownerPeerId'],capabilities:{receive:true,reply:true}};
const slot = {accountId:account.accountId,policyRevision:account.policyRevision};
const root = '/api/social/accounts/';
beforeEach(() => { send.mockImplementation(async () => Response.json(account)); });
afterEach(() => { send.mockReset(); });

// Compare the whole write without printing either side of a credential-bearing diff.
function write(index:number, method:string, path:string, expected:object) {
  const [target,init] = send.mock.calls[index];
  expect(isDeepStrictEqual(webRequest(target), {method,path:root+path}), 'named operation').toBe(true);
  const {body,...options} = init ?? {};
  expect(isDeepStrictEqual(options,{cache:'no-store',headers:{'content-type':'application/json'}}), 'request options').toBe(true);
  let data:unknown;
  try { data = JSON.parse(String(body)); } catch { throw Error('Expected a JSON write'); }
  expect(isDeepStrictEqual(data,expected), 'exact write fields and values').toBe(true);
}

describe('IM settings directory', () => {
  it('selects only the named mod, filters foreign accounts and masks unexpected private values', () => {
    const marker = crypto.randomUUID();
    const raw = {...account,appId:marker,appSecret:marker,ownerPeerIdHint:marker,
      groupAllowlist:account.groupAllowlist.map(group => ({...group,raw:marker}))};
    const directory = {providers:[bot,text],accounts:[raw,{...account,provider:text.id}]};
    const model = settingsForMod(directory,bot.modId);
    expect(JSON.stringify(model).includes(marker)).toBe(false);
    expect(model?.kind === 'bot' && model.accounts).toEqual([account]);
    expect(settingsForMod(directory,'test.missing')).toBeNull();
    expect(() => settingsForMod({...directory,accounts:[account,account]},bot.modId)).toThrow();
    expect(() => settingsForMod({providers:[{...bot,modId:'momo.qq'}],accounts:[account]},'momo.qq')).toThrow();
  });

  it('rejects ambiguous, reserved and unsupported provider descriptors', () => {
    for (const providers of [
      [bot,{...text,modId:bot.modId}], [bot,{...text,id:bot.id}],
      [{...bot,id:'qq'}], [{...bot,id:'retired'}], [{...bot,id:'../qq'}],
      [{...bot,version:2}], [{...bot,auth:'browser'}], [{...bot,fields:['appId']}],
      [{...bot,fields:[...bot.fields,'endpoint']}], [{...text,modId:bot.modId,fields:['selfId','appSecret']}],
    ]) expect(settingsForMod({providers,accounts:[]},bot.modId)).toBeNull();
  });
});

describe('IM account writes', () => {
  it('registers a no-auth adapter with only its declared self ID, never the owner or stale credentials', async () => {
    const values = {selfId:'local',ownerPeerId:'owner',appId:'old',tenantId:'old',appSecret:crypto.randomUUID()};
    const local = {...account,id:text.id,provider:text.id,hasCredential:false};
    send.mockImplementation(async () => Response.json(local));
    const registered = await changeBot(text,undefined,{action:'register',values});
    write(0,'POST','text/credentials',{selfId:'local',policyRevision:0});
    await changeBot(text,registered,{action:'configure',patch:{ownerPeerId:'owner'}});
    write(1,'PUT','text',{...slot,ownerPeerId:'owner'});
    await expect(changeBot(text,undefined,{action:'register',values:{}})).rejects.toMatchObject({code:'CONFIG'});
    expect(send.mock.calls.length).toBe(2);
  });

  it('confines the secret to registration and replacement, then uses only the current slot for controls', async () => {
    const credentials = {appId:'app',tenantId:'tenant',appSecret:crypto.randomUUID()};
    const values = {...credentials,ownerPeerId:'owner',accountId:'other',policyRevision:99,enabled:true};
    await changeBot(bot,undefined,{action:'register',values});
    write(0,'POST','feishu/credentials',{policyRevision:0,...credentials});
    await changeBot(bot,account,{action:'register',values});
    write(1,'POST','feishu/credentials',{...slot,...credentials});
    await changeBot(bot,account,{action:'clear'});
    write(2,'POST','feishu/credentials',{...slot,clear:true});
    await changeBot(bot,account,{action:'connect'});
    await changeBot(bot,account,{action:'disconnect'});
    write(3,'POST','feishu/connect',slot);
    write(4,'POST','feishu/disconnect',slot);
  });

  it('requires both group capabilities and an explicit owner field, preserving revocations', async () => {
    for (const missing of ['groups','directMention']) {
      const provider = {...bot,capabilities:{...bot.capabilities,[missing]:false}};
      for (const patch of [{permissions:{groups:true}},{groupAllowlist:account.groupAllowlist}])
        await expect(changeBot(provider,account,{action:'configure',patch})).rejects.toMatchObject({code:'UNSUPPORTED'});
    }
    await expect(changeBot({...bot,fields:['appId','tenantId']},account,{action:'configure',patch:{ownerPeerId:'x'}}))
      .rejects.toMatchObject({code:'UNSUPPORTED'});
    const grants = {ownerPeerId:null,permissions:{groups:false},groupAllowlist:[]};
    const patch = {...grants,accountId:'other',policyRevision:0,enabled:true};
    await changeBot(bot,account,{action:'configure',patch});
    write(0,'PUT','feishu',{...slot,...grants});
    expect(send.mock.calls.length).toBe(1);
  });

  it('rejects foreign input before writing and stale or switched responses before applying them', async () => {
    const change = {action:'disconnect'} as const;
    await expect(changeBot(text,account,change)).rejects.toMatchObject({code:'STALE_CONFIG'});
    expect(send.mock.calls.length).toBe(0);
    for (const invalid of [{provider:text.id},{accountId:'other'},{policyRevision:slot.policyRevision-1}]) {
      send.mockResolvedValueOnce(Response.json({...account,...invalid}));
      await expect(changeBot(bot,account,change)).rejects.toMatchObject({code:'STALE_CONFIG'});
    }
    expect(send.mock.calls.length).toBe(3);
  });

  it('surfaces only known error codes, never provider details, and never retries a conflict', async () => {
    const marker = crypto.randomUUID();
    for (const [status,detail,key] of [
      [403,{code:'AUTH_FAILED',message:marker},'im.errors.AUTH_FAILED'],
      [500,{code:marker},'social.actionError'], [409,marker,'im.errors.STALE_CONFIG'],
    ] as const) {
      send.mockResolvedValueOnce(Response.json({detail},{status}));
      const error = await changeBot(bot,account,{action:'connect'}).catch((reason:unknown) => reason);
      if (!(error instanceof IMError)) throw Error('Expected a safe IM error');
      expect((error.message + JSON.stringify(error)).includes(marker)).toBe(false);
      expect(imErrorKey(error.code)).toBe(key);
    }
    expect(send.mock.calls.length).toBe(3);
  });
});

it('reads one opaque account and refuses a mixed history', async () => {
  const signal = new AbortController().signal, accountId = 'slot + 2&x=1';
  const rows = records.map(row => ({...row,accountId}));
  send.mockResolvedValueOnce(Response.json({records:rows}));
  await expect(botRecords(bot.id,accountId,signal)).resolves.toEqual(rows);
  const [target,init] = send.mock.calls[0];
  expect(webRequest(target)).toEqual({method:'GET',path:root+'feishu/records?accountId=slot+%2B+2%26x%3D1'});
  expect(init?.signal).toBe(signal);
  send.mockResolvedValueOnce(Response.json({records:[...rows,records[0]]}));
  await expect(botRecords(bot.id,accountId,signal)).rejects.toMatchObject({code:'STALE_CONFIG'});
});

it('only ends an unknown wait for this account after the executor has stopped', async () => {
  const stopped = {...records[0],executorQuiescent:true};
  for (const row of [records[0],{...stopped,accountId:'other'},{...records[1],executorQuiescent:true}])
    await expect(closeUnknown(account,row)).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});
  expect(send.mock.calls.length).toBe(0);
  send.mockResolvedValueOnce(Response.json({records:[]}));
  await closeUnknown(account,stopped);
  write(0,'POST','feishu/reconcile',{...slot,commandId:stopped.commandId,outcome:'closed_unknown'});
  expect(send.mock.calls.length).toBe(1);
});
