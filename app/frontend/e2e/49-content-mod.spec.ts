import {test,expect} from './fixtures';
import {openModLibrary} from './mod-fixtures';
import {fileURLToPath} from 'node:url';

const bundle=fileURLToPath(new URL('../../docs/examples/evening-chimes.momomod',import.meta.url));
test('local content mod installs disabled, serves audio only when enabled and can be removed',async({page,request})=>{
  const library=await openModLibrary(page);
  await library.getByRole('button',{name:'获取模组',exact:true}).click();
  const chooser=page.waitForEvent('filechooser');
  await library.getByRole('button',{name:'导入文件',exact:true}).click();
  await (await chooser).setFiles(bundle);
  await expect(library.getByRole('button',{name:'已安装',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(page.getByRole('dialog')).toHaveCount(1);
  const mods=await (await request.get('/api/mods')).json();
  const pack=mods.mods.find((m:{resources:{type:string}[]})=>m.resources.some(r=>r.type==='bgm'));
  expect(pack.enabled).toBe(false);
  const dialog=page.getByRole('dialog',{name:pack.name,exact:true});
  const row=library.locator('.opt-row').filter({has:page.getByText(pack.name,{exact:true})});
  const toggle=row.getByRole('switch');
  try {
    expect((await request.get(pack.resources[0].url)).ok()).toBe(false);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked','true');
    const file=await request.get(pack.resources[0].url);
    expect(file.ok()).toBe(true);
    expect((await file.body()).subarray(0,4).toString()).toBe('RIFF');
    await page.reload();
    await openModLibrary(page);
    await expect(row.getByRole('switch')).toHaveAttribute('aria-checked','true');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked','false');
    expect((await request.get(pack.resources[0].url)).ok()).toBe(false);
    await row.getByRole('button',{name:`查看「${pack.name}」详情`,exact:true}).click();
    await expect(dialog.getByText(/背景音乐/)).toBeVisible();
    await expect(dialog.getByRole('switch')).toHaveCount(0);
    await dialog.getByRole('button',{name:'返回',exact:true}).click();
    const controls=row.locator('.mod-row-actions > button');
    await expect(controls.nth(0)).toHaveRole('switch');
    await expect(controls.nth(1)).toHaveAccessibleName(`查看「${pack.name}」详情`);
    await expect(controls.nth(2)).toHaveAccessibleName('卸载 '+pack.name);
    for(const icon of [controls.nth(1),controls.nth(2)]){
      await expect(icon.locator('svg')).toBeVisible();
      await expect(icon).toHaveText('');
    }
    const uninstall=row.getByRole('button',{name:'卸载 '+pack.name,exact:true});
    await uninstall.click();
    const confirmation = page.getByRole('dialog',{name:'卸载模组',exact:true});
    await expect(confirmation).toHaveAccessibleDescription(new RegExp(pack.name));
    await confirmation.getByRole('button',{name:'取消',exact:true}).click();
    await expect(uninstall).toBeFocused();
    await uninstall.click();
    await confirmation.getByRole('button',{name:'卸载模组',exact:true}).click();
    await expect(row).toHaveCount(0);
  } finally {await request.delete('/api/mods/'+pack.id);}
});

const room = {id:'room.pack',name:'Room',version:'1.0.0',kind:'content',enabled:true,resources:[],platforms:['*'],source:'local'};
const qqCatalog = {id:'momo.qq',name:'QQ',version:'1.0.0',kind:'integration',source:'official',platforms:['*'],compatible:true,capabilities:['qq'],resources:[]};
const qqInstalled = {...qqCatalog,enabled:false};

test('unavailable QQ notice preserves Room and catalog install row without enabling QQ',async({page})=>{
  let installed = false;
  await page.route(url => url.pathname === '/api/mods', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({json:installed
      ? {mods:[room,qqInstalled]}
      : {mods:[room],unavailable:['momo.qq']}});
  });
  await page.route(url => url.pathname === '/api/mods/official', route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({json:{mods:[qqCatalog]}});
  });
  await page.route(url => url.pathname === '/api/mods/official/momo.qq', route => {
    expect(route.request().method()).toBe('POST');
    installed = true;
    return route.fulfill({json:qqInstalled});
  });

  const library = await openModLibrary(page);
  const roomRow = library.locator('.opt-row').filter({has:page.getByText('Room',{exact:true})});
  await expect(roomRow).toBeVisible();
  await expect(roomRow.getByRole('switch')).toBeEnabled();
  await roomRow.getByRole('button',{name:'查看「Room」详情',exact:true}).click();
  const details = page.getByRole('dialog',{name:'Room',exact:true});
  await expect(details).toBeVisible();
  await details.getByRole('button',{name:'返回',exact:true}).click();
  const notice = library.getByRole('status').filter({hasText:'momo.qq'});
  await expect(notice).toBeVisible();

  await library.getByRole('button',{name:'获取模组',exact:true}).click();
  const qqRow = library.locator('.opt-row').filter({has:page.getByText('QQ',{exact:true})});
  await expect(qqRow).toBeVisible();
  await qqRow.getByRole('button',{name:'安装模组',exact:true}).click();

  await expect(library.getByRole('button',{name:'已安装',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(roomRow.getByRole('switch')).toHaveAttribute('aria-checked','true');
  await expect(qqRow.getByRole('switch')).toHaveAttribute('aria-checked','false');
  await expect(notice).toHaveCount(0);
});
