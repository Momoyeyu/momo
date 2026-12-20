import {test, expect} from './fixtures';
import {mockEnabledMod, openModSettings} from './mod-fixtures';

test('player QQ row keeps its compact measure across login, save and edit',async ({page,request},info)=>{
  const initial=(await (await request.get('/api/social/accounts')).json()).accounts[0];
  let signedIn=false;
  await mockEnabledMod(page,'QQ');
  await page.route(/\/api\/social\/accounts\/qq\/runtime$/,route=>route.fulfill({json:{
    provider:'qq',status:signedIn?'connected':'idle',running:signedIn,connected:signedIn,
    actualSelfId:signedIn?'10001':null,attemptId:signedIn?'fixture':null,
    error:null,executorQuiescent:!signedIn,qr:null,
  }}));

  // Compare with the 570 × 60 player row in the previous 620px account sheet.
  // Coordinates are relative to the row so the surrounding scanner can be wider.
  const measure=async(width:number,mode:'empty'|'saved'|'edit')=>{
    await page.setViewportSize({width,height:width*9/16});
    const row=page.locator('.qq-owner .opt-row');
    const box=await row.boundingBox();
    const loginBox=await page.locator('.qq-login').boundingBox();
    expect(box).toBeTruthy();expect(loginBox).toBeTruthy();
    const near=(actual:number,expected:number)=>expect(Math.abs(actual-expected)).toBeLessThan(1);
    near(box!.width,570);near(box!.height,60);near(box!.x,loginBox!.x);
    const label=await row.locator('.opt-label').boundingBox();
    near(label!.x,box!.x);near(label!.width,147);
    const value=mode==='saved'?row.getByRole('status'):row.getByRole('textbox',{name:'我的 QQ 号'});
    const valueBox=await value.boundingBox();
    near(valueBox!.x-box!.x,163);
    const action=await row.getByRole('button',{name:mode==='saved'?'编辑':'保存',exact:true}).boundingBox();
    near(action!.width,mode==='saved'?34:88);near(action!.x+action!.width,box!.x+box!.width);
    if(mode==='saved'){
      await expect(row.getByRole('textbox')).toHaveCount(0);
      await expect(row.getByRole('button',{name:'保存'})).toHaveCount(0);
    }else{
      near(valueBox!.width,mode==='empty'?307:231);
      await expect(value).toBeInViewport({ratio:1});
    }
    await page.screenshot({path:info.outputPath(`${signedIn?'online':'offline'}-${mode}-${width}.png`)});
  };

  expect(initial.ownerPeerId).toBeNull();
  let dialog=await openModSettings(page,'QQ');
  await expect(dialog.getByRole('button',{name:'登录 QQ',exact:true})).toBeEnabled();
  for(const width of [1280,960]) await measure(width,'empty');
  await dialog.getByRole('textbox',{name:'我的 QQ 号'}).fill('20002');
  await dialog.getByRole('button',{name:'保存',exact:true}).click();
  const edit=()=>dialog.getByRole('button',{name:'编辑',exact:true});
  await expect(edit()).toBeVisible();
  await dialog.getByRole('button',{name:'返回',exact:true}).click();
  dialog=await openModSettings(page,'QQ');
  for(const connected of [false,true]){
    signedIn=connected;
    await expect(dialog.getByRole('button',{name:connected?'退出登录':'登录 QQ',exact:true})).toBeEnabled();
    for(const width of [1280,960]){
      await measure(width,'saved');
      await edit().click();
      await measure(width,'edit');
      await dialog.getByRole('button',{name:'取消',exact:true}).click();
    }
  }
  await edit().click();
  await dialog.getByRole('button',{name:'清除我的 QQ 号',exact:true}).click();
  await expect(dialog.getByRole('textbox',{name:'我的 QQ 号'})).toBeEmpty();
  for(const width of [1280,960]) await measure(width,'empty');
});
