import {afterEach, expect, it, vi} from 'vitest';
vi.mock('../services/stateClient',()=>({fetchState:vi.fn(),putState:vi.fn()}));
import {fetchState,putState} from '../services/stateClient';
import type {McpExtension} from './types';
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();vi.resetAllMocks();vi.resetModules();});
async function browserStore(){vi.useFakeTimers();vi.stubGlobal('window',{});return import('./store');}
it('awaits an active PUT, flushes queued configuration and suspends writes until export completes',async()=>{
  let finish!:(ok:boolean)=>void;
  vi.mocked(putState).mockReturnValueOnce(new Promise(resolve=>finish=resolve)).mockResolvedValue(true);
  const store=await browserStore(); store.update({avatarId:'momo-k2'});
  await vi.advanceTimersByTimeAsync(300);expect(putState).toHaveBeenCalledTimes(1);
  const paused=store.pausePersistence();let settled=false;void paused.then(()=>settled=true);
  await Promise.resolve();expect(settled).toBe(false);
  finish(true);const resume=await paused;
  expect(putState).toHaveBeenCalledTimes(2);
  store.update({avatarId:'momo-k1'});await vi.advanceTimersByTimeAsync(1000);
  expect(putState).toHaveBeenCalledTimes(2);
  resume();await vi.advanceTimersByTimeAsync(300);expect(putState).toHaveBeenCalledTimes(3);
});
it('keeps old pending autosave suspended while successful restore reloads the document',async()=>{
  vi.mocked(putState).mockResolvedValue(true);const store=await browserStore();
  store.update({avatarId:'momo-k2'});await store.pausePersistence();
  expect(putState).toHaveBeenCalledTimes(1);
  store.update({avatarId:'momo-k1'});await vi.advanceTimersByTimeAsync(1000);
  expect(putState).toHaveBeenCalledTimes(1);
});
it('resumes persistence after a failed snapshot flush',async()=>{
  vi.mocked(putState).mockResolvedValueOnce(false).mockResolvedValue(true);const store=await browserStore();
  await expect(store.pausePersistence()).rejects.toThrow('Could not save configuration');
  store.update({avatarId:'momo-k2'});await vi.advanceTimersByTimeAsync(300);expect(putState).toHaveBeenCalledTimes(2);
});
it('preserves restricted MCP policy through boot and the next full state PUT',async()=>{
  const store=await browserStore();
  const extension:McpExtension={name:'game',transport:'stdio',enabled:true,command:'node',args:[],env:{},endpoint:'',headers:{},declaredPermissions:['mcp.tools','activities.game'],grantedPermissions:['mcp.tools','activities.game']};
  vi.mocked(fetchState).mockResolvedValue({revision:null,state:{...store.getState(),settings:{...store.getSettings(),extensions:[extension]}}});
  vi.mocked(putState).mockResolvedValue(true);
  await store.bootPersist();await vi.advanceTimersByTimeAsync(300);
  expect(store.getSettings().extensions[0]).toMatchObject({declaredPermissions:extension.declaredPermissions,grantedPermissions:extension.grantedPermissions});
  expect(putState).toHaveBeenLastCalledWith(expect.objectContaining({settings:expect.objectContaining({extensions:[extension]})}));
});

it('replays only unacknowledged switches after quitting before debounce, then releases the journal',async()=>{
 const values=new Map<string,string>();
 vi.stubGlobal('localStorage',{getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>values.set(k,v),removeItem:(k:string)=>values.delete(k)});
 const first=await browserStore();const remote=JSON.parse(JSON.stringify(first.getState()));
 first.updateGeneral({petCloseUp:true,petDialogCollapsed:false,voiceMuted:true,textSpeed:37});
 // Simulate an immediate process exit: no pending timer gets to write the API.
 vi.clearAllTimers();vi.resetModules();
 const second=await browserStore();
 vi.mocked(fetchState).mockResolvedValue({revision:null,state:remote});vi.mocked(putState).mockResolvedValue(true);
 await second.bootPersist();
 expect(second.getSettings().general).toMatchObject({petCloseUp:true,petDialogCollapsed:false,voiceMuted:true,textSpeed:37});
 await vi.advanceTimersByTimeAsync(300);
 expect(JSON.parse(values.get('momo-general.pending.v1')!)).toEqual({});
 // A later import/remote setting wins once the previous choice was acknowledged.
 remote.settings.general.petCloseUp=false;
 vi.resetModules();const third=await browserStore();await third.bootPersist();
 expect(third.getSettings().general.petCloseUp).toBe(false);
});
it('does not erase a newer choice when an older save finishes',async()=>{
 const values=new Map<string,string>();
 vi.stubGlobal('localStorage',{getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>values.set(k,v),removeItem:(k:string)=>values.delete(k)});
 let finish!:(ok:boolean)=>void;
 vi.mocked(putState).mockReturnValueOnce(new Promise(resolve=>finish=resolve));
 const store=await browserStore();store.updateGeneral({petCloseUp:true});
 await vi.advanceTimersByTimeAsync(300);store.updateGeneral({petCloseUp:false});
 finish(true);await Promise.resolve();await Promise.resolve();
 expect(JSON.parse(values.get('momo-general.pending.v1')!)).toEqual({petCloseUp:false});
});

it('flushes before chat, holds manual autosaves, then writes the merged settings', async () => {
  const store = await browserStore();
  vi.mocked(putState).mockResolvedValue(true);
  store.updateGeneral({ voiceMuted: true, musicMuted: true });
  const turn = await store.beginChatSettings();
  expect(putState).toHaveBeenCalledTimes(1);
  expect(putState).toHaveBeenLastCalledWith(expect.objectContaining({
    settings: expect.objectContaining({ general: expect.objectContaining({ voiceMuted: true, musicMuted: true }) }),
  }));
  store.updateGeneral({ voiceVolume: 51, textSpeed: 73 });
  await turn.apply({ t: 'settings_changed', patch: { general: { voiceMuted: false, musicMuted: false, voiceVolume: 70 } } });
  await vi.advanceTimersByTimeAsync(500);
  expect(putState).toHaveBeenCalledTimes(1);
  expect(store.getSettings().general).toMatchObject({ voiceMuted: false, musicMuted: false, voiceVolume: 51, textSpeed: 73 });
  turn.close();
  await vi.advanceTimersByTimeAsync(300);
  expect(putState).toHaveBeenCalledTimes(2);
  expect(putState).toHaveBeenLastCalledWith(expect.objectContaining({
    settings: expect.objectContaining({ general: expect.objectContaining({
      voiceMuted: false, musicMuted: false, voiceVolume: 51, textSpeed: 73,
    }) }),
  }));
});

it('reflects a committed portrait and MCP registry without reposting them', async () => {
  const store = await browserStore();
  vi.mocked(putState).mockResolvedValue(true);
  const initial = store.getState();
  const turn = await store.beginChatSettings();
  vi.mocked(fetchState).mockResolvedValue({ revision: null, state: { ...initial, avatarId: 'momo-k2', settings: {
    ...initial.settings, general: { ...initial.settings.general, lang: 'en' }, extensions: [{
    name: 'fixture', transport: 'http', enabled: false, command: '', args: [], env: {},
    endpoint: 'https://example.test/mcp', headers: {},
  }] } } });
  await turn.apply({ t: 'settings_changed', patch: { avatarId: 'momo-k2', general: { lang: 'en' } }, extensionsChanged: true });
  turn.close();
  await vi.advanceTimersByTimeAsync(300);
  expect(putState).not.toHaveBeenCalled();
  expect(store.getAvatarId()).toBe('momo-k2');
  expect(store.getSettings().general.lang).toBe('en');
  expect(store.getSettings().extensions).toMatchObject([{ name: 'fixture', enabled: false }]);
});

it('recovers a missed receipt before allowing a queued whole-document save', async () => {
  const store = await browserStore();
  vi.mocked(putState).mockResolvedValue(true);
  const ext = (name: string): McpExtension => ({
    name, transport: 'http', enabled: true, command: '', args: [], env: {},
    endpoint: `https://example.test/${name}`, headers: {},
  });
  const before = store.getSettings();
  const duplicate = { ...ext('first'), endpoint: 'https://example.test/legacy' };
  store.update({ settings: { ...before, extensions: [ext('first'), duplicate] } });
  const turn = await store.beginChatSettings();
  const initial = store.getState();
  store.update({ settings: {
    ...initial.settings, general: { ...initial.settings.general, textSpeed: 93 },
    extensions: [ext('first'), { ...duplicate, enabled: false }, ext('manual')],
  } });
  vi.mocked(fetchState).mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue({ revision: null, state: {
    ...initial, settings: { ...initial.settings, general: { ...initial.settings.general, musicMuted: true },
      extensions: [...initial.settings.extensions, ext('committed')] },
  } });
  await turn.reconcile();
  turn.close();
  await vi.advanceTimersByTimeAsync(300);
  expect(putState).toHaveBeenCalledTimes(1);
  store.updateGeneral({ sentenceSpeed: 66 });
  await vi.advanceTimersByTimeAsync(300);
  expect(putState).toHaveBeenCalledTimes(2);
  expect(putState).toHaveBeenLastCalledWith(expect.objectContaining({
    settings: expect.objectContaining({
      general: expect.objectContaining({ musicMuted: true, textSpeed: 93, sentenceSpeed: 66 }),
      extensions: [ext('first'), { ...duplicate, enabled: false }, ext('committed'), ext('manual')],
    }),
  }));
});

it('preserves opaque legacy fields and never writes a retired catalog back during connection setup', async () => {
  const store = await browserStore();
  const legacy = { ...store.getState(), future: { keep: true }, avatars: [{ id: 'legacy' }] };
  Object.assign(legacy, { avatarId: 'legacy' });
  vi.mocked(fetchState).mockResolvedValue({ revision: null, state: legacy });
  vi.mocked(putState).mockResolvedValue(true);
  await store.bootPersist();
  await store.saveModelConnection({ ...legacy.settings.llm, model: 'test' }, new AbortController().signal);
  for (const [profile] of vi.mocked(putState).mock.calls) {
    expect(profile).toMatchObject({ avatarId: 'momo-k1', future: { keep: true } });
    expect(profile).not.toHaveProperty('avatars');
  }
  expect(store.getSettings().llm.model).toBe('test');
});
