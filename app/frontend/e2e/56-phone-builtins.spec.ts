import {test,expect} from './fixtures';
import {bootChat,readState,writeState,useStateRestore} from './helpers';
import {phoneEvents} from './phoneEvents';

test.use({timezoneId:'America/New_York'});
test.afterEach(useStateRestore());

test('phone centers the notebook icon and keeps installed apps visible when returning home',async({page,request},info)=>{
 const state=await readState(request);
 const {general}=state.settings as {general:Record<string,unknown>};
 general.phonePresentation='closed';
 await writeState(request,state);
 let channelAvailable=false;
 let channelInstalled=true;
 const events=await phoneEvents(page,request);
 let snapshotGate: Promise<void> | undefined;
 await page.route('**/api/phone?**',async r=>{
  await snapshotGate;
  await r.fulfill(channelAvailable?{json:{
  ...events.version,
  apps:channelInstalled?[{id:'momo-qq',provider:'qq',name:'QQ',enabled:true,pending:1}]:[],accountKey:'qq-fixture',
  pending:0,conversations:[],messages:[],operations:[],hasMore:false,nextBefore:null,activity:null,
  }}:{status:503});
 });
 await page.route('**/api/memories',r=>r.fulfill({json:[
  {id:'note-old',content:'上一次写下的事。',createdAt:'2026-11-20T12:00:00Z',pinned:false},
  {id:'note-new',content:'记得一起去看了海。',createdAt:'2026-11-22T12:00:00Z',pinned:false},
 ]}));
 await bootChat(page);
 await page.locator('.phone-toggle').click();
 const phone=page.locator('.phone-surface');
 await expect(phone.getByRole('button',{name:'时钟',exact:true})).toBeVisible();
 await expect(phone.getByRole('button',{name:'QQ',exact:true})).toHaveCount(0);
 const notebook=phone.getByRole('button',{name:'记事本',exact:true});
 const iconOffset=await notebook.locator('svg').evaluate(svg=>{
  const bounds=(svg as SVGSVGElement).getBBox();
  return [bounds.x+bounds.width/2-12,bounds.y+bounds.height/2-12];
 });
 expect.soft(iconOffset).toEqual([0,0]);
 await notebook.click();
 await expect(phone.getByRole('heading',{name:'记事本'})).toBeVisible();
 await expect(phone.locator('.phone-notes p')).toHaveText(['记得一起去看了海。','上一次写下的事。']);
 await page.screenshot({path:info.outputPath('phone-notebook.png')});
 await phone.getByRole('button',{name:'返回',exact:true}).click();
 await expect(phone.getByRole('button',{name:'时钟',exact:true})).toBeVisible();
 channelAvailable=true;
 await events.changed("account");
 await expect(phone.locator('.phone-app')).toHaveText(['记事本','时钟','QQ']);

 const qq=phone.getByRole('button',{name:'QQ',exact:true});
 let resumeSnapshot!: () => void;
 snapshotGate=new Promise<void>(resolve=>{resumeSnapshot=resolve;});
 try {
  await notebook.click();
  await phone.getByRole('button',{name:'返回',exact:true}).click();
  await expect(qq.locator('.phone-dot')).toBeVisible({timeout:1000});
  await phone.getByRole('button',{name:'时钟',exact:true}).click();
  await phone.locator('.phone-home-bar').click();
  await expect(qq).toBeVisible({timeout:1000});
  await qq.click();
  await phone.getByRole('button',{name:'返回',exact:true}).click();
  await expect(qq).toBeVisible({timeout:1000});
 } finally {
  channelInstalled=false;
  resumeSnapshot();
  await events.changed("account");
 }
 await expect(qq).toHaveCount(0);
});

test('phone shows system time by default and persists its selected zone',async({page,request},info)=>{
 const state=await readState(request);
 const {general}=state.settings as {general:Record<string,unknown>};
 delete general.phoneTimeZone;
 general.phonePresentation='closed';
 await writeState(request,state);
 await page.clock.setFixedTime(new Date('2026-11-23T02:10:00Z'));
 await page.route('**/api/phone?**',r=>r.fulfill({json:{
  apps:[],accountKey:'',pending:0,conversations:[],messages:[],operations:[],hasMore:false,nextBefore:null,activity:null,
 }}));
 await bootChat(page);
 await page.locator('.phone-toggle').click();
 const phone=page.locator('.phone-surface');
 const statusTime=phone.locator('.phone-status-time');
 await expect(statusTime).toHaveText('21:10');
 await phone.getByRole('button',{name:'时钟',exact:true}).click();
 const zone=phone.getByRole('button',{name:/^时区/});
 const search=phone.getByRole('combobox',{name:'搜索时区'});
 await expect(zone).toHaveAccessibleName(/跟随系统/);
 await zone.press('ArrowDown');
 await expect(search).toBeFocused();
 await search.fill('no-matching-zone');
 await expect(phone.getByText('未找到时区')).toBeVisible();
 await search.press('Escape');
 await expect(zone).toBeFocused();
 await zone.click();
 await search.fill('shanghai');
 await expect(phone.getByRole('option',{name:'Asia/Shanghai'})).toBeVisible();
 await search.press('Enter');
 await expect(statusTime).toHaveText('10:10');
 await expect(phone.locator('.momo-clock-face time')).toHaveText('10:10');
 await page.screenshot({path:info.outputPath('phone-clock.png')});
 await expect.poll(async()=>((await readState(request)).settings as {general:{phoneTimeZone?:string}}).general.phoneTimeZone).toBe('Asia/Shanghai');
 await page.reload();
 await expect(statusTime).toHaveText('10:10');
 await phone.getByRole('button',{name:'时钟',exact:true}).click();
 await zone.click();
 await search.fill('跟随系统');
 await phone.getByRole('option',{name:/跟随系统/}).click();
 await expect(statusTime).toHaveText('21:10');
 // A restored profile must not race the combobox's debounced settings PATCH.
 await expect.poll(async()=>((await readState(request)).settings as {general:{phoneTimeZone?:string}}).general.phoneTimeZone ?? '').toBe('');
 await page.locator('.phone-close').click();
 await expect.poll(async()=>((await readState(request)).settings as {general:{phonePresentation?:string}}).general.phonePresentation).toBe('closed');
});

test('keyboard navigation keeps focus through long notes, app changes and reopening the clock',async({page,request})=>{
 const state=await readState(request);
 const {general}=state.settings as {general:Record<string,unknown>};
 general.phonePresentation='closed';
 await writeState(request,state);
 await page.route('**/api/phone?**',r=>r.fulfill({json:{
  apps:[],accountKey:'',pending:0,conversations:[],messages:[],operations:[],hasMore:false,nextBefore:null,activity:null,
 }}));
 await page.route('**/api/memories',r=>r.fulfill({json:[{
  id:'long-note',createdAt:'2026-11-22T12:00:00Z',pinned:false,content:'海边的日记。\n'.repeat(48),
 }]}));
 await page.setViewportSize({width:800,height:450});
 await bootChat(page);

 const toggle=page.locator('.chat-toolbar .phone-toggle'),phone=page.locator('.phone-surface');
 const phase=phone.locator('.blur-presence');
 const button=(name:string)=>phone.getByRole('button',{name,exact:true});
 const clock=phone.getByRole('heading',{name:'时钟',exact:true});
 const notes=phone.getByRole('region',{name:'记事本'});
 // Only seed focus once. Locator.press would mask a broken focus handoff.
 const pressTo=async(key:string,target:typeof toggle)=>{
  await page.keyboard.press(key);
  await expect(target).toBeFocused();
 };
 await toggle.focus();
 await pressTo('Enter',button('记事本'));
 await expect(phase).toHaveAttribute('data-phase','visible');
 await pressTo('Enter',button('返回'));
 await expect(notes).toContainText('海边的日记');
 await pressTo('Tab',notes);
 const before=await notes.evaluate(el=>el.scrollTop);
 await page.keyboard.press('PageDown');
 await expect.poll(()=>notes.evaluate(el=>el.scrollTop)).toBeGreaterThan(before);
 await pressTo('Shift+Tab',button('返回'));
 await pressTo('Enter',button('记事本'));
 await pressTo('Tab',button('时钟'));
 await pressTo('Space',button('返回'));
 await expect(clock).toBeVisible();
 await pressTo('Shift+Tab',button('收起手机'));
 await pressTo('Enter',toggle);
 await expect(phone).toHaveAttribute('inert','');
 await expect(phase).toHaveAttribute('data-phase','hidden');
 await pressTo('Enter',button('返回'));
 await expect(phase).toHaveAttribute('data-phase','visible');
 await expect(clock).toBeVisible();
 await pressTo('Enter',button('时钟'));
});

test.describe('short clocks',()=>{
 test.use({timezoneId:'America/Argentina/Buenos_Aires'});
 for (const lang of ['zh','en','ja']) test(`a long selected time zone stays readable in ${lang}`, async ({page,request})=>{
  const state=await readState(request);
  Object.assign((state.settings as {general:Record<string,unknown>}).general,{
   lang, phonePresentation:'closed', phoneTimeZone:'', voiceMuted:true, microphoneEnabled:false,
  });
  await page.route('**/api/state', r => r.fulfill({json:state}));
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.clock.setFixedTime(new Date('2026-12-23T10:12:00Z'));
  await bootChat(page);
  await page.locator('.phone-toggle').click();
  await page.locator('[data-app=clock]').click();
  const trigger=page.locator('#phone-time-zone');
  for (const height of [283,328,376,405,406]) {
   await page.setViewportSize({width:Math.ceil(height*16/9),height});
   await trigger.press('ArrowDown');
   const selected=page.locator('.phone-clock [role=option][aria-selected=true]');
   await expect(selected).toContainText('Buenos Aires');
   await expect(selected).toBeInViewport({ratio:0.99});
   await expect(trigger).toBeInViewport({ratio:0.99});
   await page.keyboard.press('Escape');
   await expect(trigger).toBeFocused();
  }
 });
});
