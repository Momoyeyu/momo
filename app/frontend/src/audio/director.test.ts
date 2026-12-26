import {it,expect} from 'vitest';
import {MusicDirector} from './director';
it('keeps music across subpages; chooses night and intro deterministically',()=>{
 const chosen:string[]=[];const d=new MusicDirector(id=>chosen.push(id),()=>0,()=>23);
 d.page('chat',false);d.page('settings',false);d.page('chat',false);expect(chosen).toEqual(['night']);
 d.page('chat',true);expect(chosen.at(-1)).toBe('connection');d.page('title',false);expect(chosen.at(-1)).toBe('title');
});
it('requires two distinct consistent dialogue turns and minimum residence',()=>{
 const chosen:string[]=[];let now=0;const d=new MusicDirector(id=>chosen.push(id),()=>now,()=>12);d.page('chat',false);
 d.cue('bright','a');d.cue('bright','a');expect(chosen).toEqual(['daily']);d.cue('bright','b');expect(chosen).toEqual(['daily']);now=61000;d.cue('bright','c');expect(chosen.at(-1)).toBe('uplift');
 d.cue('neutral','d');d.cue('bright','e');now=122000;d.cue('neutral','f');expect(chosen.at(-1)).toBe('uplift');d.cue('neutral','g');expect(chosen.at(-1)).toBe('daily');
});
it('serious comfort overrides bright music without letting remote/unknown cues act',()=>{
 const chosen:string[]=[];const d=new MusicDirector(id=>chosen.push(id),()=>70000,()=>12);d.page('chat',false);d.cue('https://evil.example/music','x');d.cue('comfort','a');expect(chosen).toEqual(['daily','comfort']);d.page('settings',false);d.cue('bright','b');d.cue('bright','c');expect(chosen.at(-1)).toBe('comfort');
});
it('explicit music requests switch immediately, deduplicate and persist until auto',()=>{
 const chosen:string[]=[];let now=0;const d=new MusicDirector(id=>chosen.push(id),()=>now,()=>12);d.page('chat',false);
 d.command('next','a');expect(chosen.at(-1)).toBe('night');d.command('next','a');expect(chosen).toHaveLength(2);
 now=120000;d.cue('comfort','b');expect(chosen.at(-1)).toBe('night');
 d.command('title','c');d.page('log',false);d.page('chat',false);expect(chosen.at(-1)).toBe('title');
 d.command('auto','d');expect(chosen.at(-1)).toBe('daily');d.cue('comfort','e');expect(chosen.at(-1)).toBe('comfort');
 d.page('title',false);d.page('chat',false);expect(chosen.at(-1)).toBe('summer');
});
it('rejects unknown, subpage and intro music commands',()=>{
 const chosen:string[]=[];const d=new MusicDirector(id=>chosen.push(id),()=>0,()=>12);
 d.command('next','a');d.page('chat',true);d.command('next','b');expect(chosen).toEqual(['connection']);
 d.page('chat',false);d.command('https://example.com','c');d.command({},'d');expect(chosen.at(-1)).toBe('daily');
 d.page('settings',false);d.command('night','e');expect(chosen.at(-1)).toBe('daily');
});

it("follows the four light phases without interrupting explicit selections, comfort or subpages", () => {
  let hour = 5;
  const chosen: string[] = [];
  const d = new MusicDirector(id => chosen.push(id), () => 0, () => hour);
  d.page("chat", false);
  hour = 10;
  d.syncRoom();
  hour = 17;
  d.syncRoom();
  d.page("settings", false);
  hour = 20;
  d.syncRoom();
  expect(chosen).toEqual(["morning", "daily", "evening"]);
  d.page("chat", false);
  d.command("morning", "first");
  hour = 18;
  d.syncRoom();
  expect(chosen.slice(-2)).toEqual(["night", "morning"]);
  d.command("auto", "second");
  expect(chosen.at(-1)).toBe("evening");
  d.cue("comfort", "third");
  hour = 22;
  d.syncRoom();
  expect(chosen.at(-1)).toBe("comfort");
});

it("keeps a mod's daytime soundtrack across the morning and evening", () => {
  let hour = 6;
  const chosen: string[] = [];
  const d = new MusicDirector(id => chosen.push(id), () => 0, () => hour);
  d.syncRoom(true);
  d.page("chat", false);
  hour = 18;
  d.syncRoom();
  expect(chosen).toEqual(["daily"]);
  d.syncRoom(false);
  expect(chosen).toEqual(["daily", "evening"]);
});

it('reserves alternate arrangements for a fresh visit, never a settings round trip', () => {
  for (const [hour, initial, alternate] of [
    [6, 'morning', 'window'], [14, 'daily', 'summer'], [18, 'evening', 'window'], [21, 'night', 'lamp'],
  ] as const) {
    const chosen: string[] = [];
    const d = new MusicDirector(id => chosen.push(id), () => 0, () => hour);
    d.page('chat', false);
    d.page('settings', false);
    d.page('chat', false);
    d.page('title', false);
    d.page('chat', false);
    d.page('backlog', false);
    d.page('chat', false);
    expect(chosen).toEqual([initial, 'title', alternate]);
    d.syncRoom(true);
    expect(chosen.at(-1)).toBe(hour === 21 ? 'lamp' : 'daily');
    d.command('early', 'choice');
    d.syncRoom(false);
    expect(chosen.at(-1)).toBe('early');
  }
});

it('lets a second bright passage take the jazz variation without changing during a sustained mood', () => {
  const chosen: string[] = [];
  let time = 0;
  const d = new MusicDirector(id => chosen.push(id), () => time, () => 12);
  d.page('chat', false);
  for (const [index, mood] of ['bright', 'bright', 'neutral', 'bright', 'bright'].entries()) {
    time += 65000;
    d.cue(mood, index + 'a');
    d.cue(mood, index + 'b');
  }
  expect(chosen).toEqual(['daily', 'uplift', 'daily', 'early']);
  d.cue('comfort', 'distress');
  expect(chosen.at(-1)).toBe('comfort');
});
