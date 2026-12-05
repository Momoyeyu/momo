import {test,expect} from './fixtures';
import {openModLibrary} from './mod-fixtures';
import {bootChat,openTab,gotoRoute} from './helpers';

for (const viewport of [{width:1280,height:720},{width:1920,height:1080}]) {
  test('core controls and optional mod entries are reachable at '+viewport.width,async({page})=>{
    await page.setViewportSize(viewport);
    await page.route('**/api/mods',route=>route.fulfill({json:{mods:[]}}));
    await page.route('**/api/mods/official',route=>route.fulfill({json:{mods:[
      {id:'momo.qq',name:'QQ',version:'1.0.0',compatible:true},
      {id:'momo.minecraft',name:'Minecraft',version:'1.0.0',compatible:true},
    ]}}));
    await bootChat(page);
    await openTab(page,'定制');
    const section=page.locator('#config-customize .customize-library');
    await expect(section.getByRole('button',{name:'管理模组',exact:true})).toBeVisible();
    await expect(section).not.toContainText(/QQ|Minecraft/);
    const library=await openModLibrary(page);
    const heading=library.locator('.mod-dialog-heading');
    const back=heading.getByRole('button',{name:'返回',exact:true});
    await expect(back).toBeVisible();
    await expect(back).toHaveCSS('width','40px');
    await expect(back).toHaveCSS('height','40px');
    await expect(heading.getByRole('heading',{name:'模组库'})).toBeVisible();
    await expect(library.locator('.modal-foot')).toHaveCount(0);

    await expect(library.getByText('还没有安装模组。')).toBeVisible();
    await expect(library.getByRole('button',{name:'安装模组'})).toHaveCount(0);
    await library.getByRole('button',{name:'获取模组'}).click();
    for(const name of ['QQ','Minecraft']){
      const row=library.locator('.opt-row').filter({has:page.getByText(name,{exact:true})});
      await expect(row.getByRole('button',{name:'安装模组'})).toBeEnabled();
    }
    await library.getByRole('button',{name:'返回'}).click();
    await openTab(page,'操作');
    await expect(page.locator('#config-operations')).toBeInViewport();
    await gotoRoute(page,'chat');
    await expect(page.getByRole('button',{name:'拓展',exact:true})).toHaveCount(0);
  });
}

test('the official library offers numeric upgrades and preserves newer installed mods', async ({page}) => {
  const qq = {id:'momo.qq', name:'QQ', version:'1.9.0', kind:'integration', source:'official',
    platforms:['darwin-arm64'], enabled:true, capabilities:['qq'], resources:[]};
  const minecraft = {...qq, id:'momo.minecraft', name:'Minecraft', version:'2.0.0', capabilities:['minecraft']};
  await page.route('**/api/mods', route => route.fulfill({json:{mods:[qq, minecraft]}}));
  await page.route('**/api/mods/official', route => route.fulfill({json:{mods:[
    {id:qq.id, name:qq.name, version:'1.10.0', compatible:true},
    {id:minecraft.id, name:minecraft.name, version:'1.0.0', compatible:true},
  ]}}));
  await page.route('**/api/mods/official/momo.qq', route => {
    expect(route.request().method()).toBe('POST');
    qq.version='1.10.0';
    return route.fulfill({json:qq});
  });
  await bootChat(page);
  const library=await openModLibrary(page);
  await library.getByRole('button',{name:'获取模组'}).click();
  await expect(library.getByText('Minecraft',{exact:true})).toHaveCount(0);
  await library.getByRole('button',{name:'更新模组'}).click();
  await expect(library.getByRole('button',{name:'更新模组'})).toHaveCount(0);
  expect(qq.version).toBe('1.10.0');
});
