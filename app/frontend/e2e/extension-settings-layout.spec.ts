import {test,expect} from './fixtures';
import {defaults} from '../src/lib/settingsSchema';
import {mockEnabledMod,openModLibrary,openModSettings} from './mod-fixtures';
import {openCustomize} from './helpers';

test.beforeEach(async({page})=>{
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.route('**/api/intro',r=>r.fulfill({json:{phase:'completed',configurationValid:true}}));
});

test.describe('picker focus inside settings dialogs',()=>{
  test.use({hasTouch:true});

  test('mouse and touch leave navigation on the picker before Escape reaches its dialog',async({page,browserName})=>{
    const state=defaults();
    state.settings.extensions=[{name:'Fixture',enabled:false,transport:'stdio',command:'demo',args:[],env:{},endpoint:'',headers:{}}];
    await page.route('**/api/state',r=>r.fulfill({json:state}));
    await page.route('**/api/mods',r=>r.fulfill({json:{mods:[]}}));
    await openCustomize(page);
    await page.locator('.mcp-row').filter({hasText:'Fixture'}).getByRole('button',{name:'编辑',exact:true}).click();
    const editor=page.locator('.ext-modal');
    const face=editor.locator('.sel-face');
    const command=editor.getByRole('textbox',{name:'命令',exact:true});
    await command.focus();
    // Reproduce WebKit's unfocused button click in the default Chromium suite too.
    if(browserName==='chromium')await face.evaluate(el=>el.addEventListener('mousedown',e=>e.preventDefault(),{capture:true,once:true}));
    await face.locator('span').first().click();
    await expect(face).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(editor.locator('[role="option"][data-highlighted]')).toHaveText('SSE');
    await page.keyboard.press('Tab');
    await expect(command).toBeFocused();
    await expect(face).toHaveAttribute('aria-expanded','false');
    await face.tap();
    await expect(face).toBeFocused();
    await expect(face).toHaveAttribute('aria-expanded','true');
    await page.keyboard.press('Escape');
    await expect(face).toHaveAttribute('aria-expanded','false');
    await expect(face).toBeFocused();
    await expect(face).toContainText('stdio');
    await page.keyboard.press('Escape');
    await expect(editor).toBeHidden();
  });
});

test('MCP actions stay paired beside search and a failed probe remains readable in the editor',async({page})=>{
  const state=defaults();
  state.settings.extensions=Array.from({length:9},(_,i)=>({
    name:'Demo '+i,enabled:i===0,transport:'stdio',command:'demo',args:[],env:{KEY:'value'},endpoint:'',headers:{},
  }));
  const failure='DemoError'.repeat(18);
  await page.route('**/api/state',r=>r.fulfill({json:state}));
  await page.route('**/api/extensions/probe',r=>r.fulfill({json:{ok:false,error:failure}}));
  await page.route('**/api/mods',r=>r.fulfill({json:{mods:[]}}));
  await page.setViewportSize({width:960,height:540});
  await openCustomize(page);
  const panel=page.locator('.mcp-section');
  const row=panel.locator('.mcp-row').filter({hasText:'Demo 0'});
  await row.scrollIntoViewIfNeeded();
  await expect(row).toContainText('连接失败');
  const actions=panel.locator('.mcp-heading .mcp-actions');
  const positions=await actions.locator('button').evaluateAll(items=>items.map(el=>el.getBoundingClientRect().top));
  expect(positions).toHaveLength(2);
  expect(positions[0]).toBe(positions[1]);
  await page.evaluate(()=>document.documentElement.classList.add('desktop-shell'));
  await page.setViewportSize({width:427,height:240});
  const identity=row.locator('.mcp-identity');
  expect(await identity.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  expect((await panel.getByRole('searchbox').boundingBox())!.width).toBeGreaterThan(100);
  await row.getByRole('button',{name:'编辑',exact:true}).click();
  const editor=page.locator('.ext-modal');
  const transport=editor.locator('.sel-face > span:first-child');
  await expect(transport).toHaveText(/stdio/);
  expect(await transport.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({width:640,height:360});
  await expect(editor.getByRole('status')).toHaveText(failure);
  const save=editor.getByRole('button',{name:'保存',exact:true});
  await save.scrollIntoViewIfNeeded();
  await expect(save).toBeInViewport({ratio:1});
  expect(await editor.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press('Escape');
  await expect(row.getByRole('button',{name:'编辑',exact:true})).toBeFocused();
});

test('a long world name and the installation prompt fit the short desktop stage',async({page},info)=>{
  await mockEnabledMod(page,'Minecraft');
  const worldName='Mountain_'.repeat(10);
  const requests:string[]=[];
  await page.route('**/api/minecraft/**',r=>{
    const path=new URL(r.request().url()).pathname;
    if(r.request().method()!=='GET')requests.push(path);
    return r.fulfill({json:path.endsWith('/sessions')
      ? {sessions:[{id:'demo',pid:42,world:'local/demo',worldName,playerName:'Demo',ready:true}]}
      : {active:true,sessionId:'demo',generation:1,permissions:['game.observe'],tasks:[]}});
  });
  await page.setViewportSize({width:640,height:360});
  const companion=await openModSettings(page,'Minecraft');
  await page.evaluate(()=>document.documentElement.classList.add('desktop-shell'));
  await expect(companion).toContainText(worldName);
  expect(await companion.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  const update=companion.getByRole('button',{name:'更新…',exact:true});
  await update.click();
  const confirm=page.locator('.minecraft-install-confirm');
  await confirm.getByRole('textbox').fill('/fixture/'+'world-'.repeat(20));
  const install=confirm.getByRole('button',{name:'安装',exact:true});
  for(const width of [640,480]){
    await page.setViewportSize({width,height:width*9/16});
    await install.scrollIntoViewIfNeeded();
    await expect(install).toBeInViewport({ratio:1});
    expect(await confirm.evaluate(el=>{
      const sheet=el.getBoundingClientRect(),actions=el.querySelector('.modal-foot')!.getBoundingClientRect();
      return actions.bottom<=sheet.bottom&&actions.top>=sheet.top&&el.scrollWidth<=el.clientWidth+1;
    })).toBe(true);
    await page.screenshot({path:info.outputPath(`install-${width}.png`)});
  }
  await page.keyboard.press('Escape');
  await expect(update).toBeFocused();
  expect(requests).toEqual([]);
});

test('a mod library can page, recover a failed catalog read and show an empty catalog at small scale',async({page})=>{
  const mods=Array.from({length:8},(_,i)=>({
    id:'demo.'+i,name:i?'Demo '+i:'Sample_'.repeat(9),version:'1.0.0',enabled:true,
    kind:'content',source:'local',platforms:['*'],resources:[],runtimeError:i?null:'stale',
  }));
  let reads=0;
  await page.route('**/api/mods',r=>r.fulfill({json:{mods}}));
  await page.route('**/api/mods/official',r=>++reads===1?r.fulfill({status:503,json:{detail:'offline'}}):r.fulfill({json:{mods:[]}}));
  const library=await openModLibrary(page);
  await page.evaluate(()=>document.documentElement.classList.add('desktop-shell'));
  await page.setViewportSize({width:427,height:240});
  await expect(library.locator('.mod-row-actions')).toHaveCount(5);
  expect(await library.locator('.mod-library-rows .opt-row').evaluateAll(rows=>rows.every(row=>{
    const name=row.querySelector('.opt-label')!.getBoundingClientRect();
    const actions=row.querySelector('.mod-row-actions')!.getBoundingClientRect();
    return name.right<=actions.left&&actions.right<=row.getBoundingClientRect().right+1;
  }))).toBe(true);
  await library.getByRole('button',{name:'下一页',exact:true}).click();
  await expect(library.locator('.mod-row-actions')).toHaveCount(3);
  await library.getByRole('button',{name:'获取模组',exact:true}).click();
  await expect(library.getByRole('alert')).toContainText('无法加载官方模组列表');
  await library.getByRole('button',{name:'重新加载',exact:true}).click();
  await expect(library.locator('.blank-page')).toContainText('没有可安装或更新的官方模组');
  expect(await library.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
});
