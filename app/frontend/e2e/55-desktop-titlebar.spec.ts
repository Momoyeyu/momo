import {expect,test} from './fixtures';
import {bootChat,openApp} from './helpers';

test('desktop matte fills the actual gaps and leaves the 16:9 stage and drag strip intact',async({page,baseURL},info)=>{
 await page.addInitScript(baseUrl=>{
  window.momoDesktop={
   getRuntime:async()=>({baseUrl,token:'isolated-titlebar'}),
   getWindowState:async()=>({mode:'chat',clickThrough:false}),
   setWindowMode:async mode=>({mode,clickThrough:false}),
   onWindowStateChanged:()=>()=>{},
  };
 },baseURL!);
 await page.setViewportSize({width:1280,height:800});
 await openApp(page);
 const grip=page.locator('.desktop-window-grip');
 await expect(page.locator('[data-tauri-drag-region]')).toHaveCount(1);
 const stage=page.locator('.app-stage');
 const matte=page.locator('.desktop-stage-matte');
 await expect(matte).toBeVisible({timeout:2000});
 await expect(matte).toHaveCSS('pointer-events','none');
 await expect(matte).toHaveAttribute('aria-hidden','true');
 const motif=await matte.getAttribute('data-motif');
 expect(motif).toMatch(/^(pulse|phase|hello)$/);
 for(const [width,height] of [[1280,900],[1280,752],[1440,700],[960,540]]){
  await page.setViewportSize({width,height});
  await expect(grip).toBeVisible();
  await expect(grip).toHaveAttribute('data-tauri-drag-region','true');
  await expect(grip).toHaveCSS('app-region','drag');
  await expect(grip).toHaveCSS('user-select','none');
  const bar=(await grip.boundingBox())!;
  const picture=(await stage.boundingBox())!;
  expect(bar.y).toBe(0);
  expect(bar.height).toBeGreaterThanOrEqual(28);
  expect(bar.y+bar.height).toBeLessThanOrEqual(picture.y);
  expect(picture.width/picture.height).toBeCloseTo(16/9,2);
  const pixelTolerance = .04;
  expect(Math.abs(picture.y - bar.height - (height - picture.y - picture.height))).toBeLessThan(pixelTolerance);
  expect(Math.abs(picture.x - (width - picture.x - picture.width))).toBeLessThan(pixelTolerance);
  await expect(matte).toHaveAttribute('data-motif',motif!);
  const upper=matte.locator('[data-edge=top] img');
  const right=matte.locator('[data-edge=right] .stage-matte-motif');
  if(height===900){
   await expect(upper).toBeVisible();
   await expect(right).toBeHidden();
   await page.screenshot({path:info.outputPath('matte-top-bottom.png')});
  }else if(width===1440){
   await expect(upper).toBeHidden();
   await expect(right).toBeVisible();
   const band=(await matte.locator('[data-edge=right]').boundingBox())!;
   const ornament=(await right.boundingBox())!;
   expect(ornament.x).toBeGreaterThan(band.x);
   expect(ornament.x + ornament.width).toBeLessThan(band.x + band.width);
   expect(ornament.x + ornament.width / 2).toBeCloseTo(band.x + band.width / 2, 1);
   await page.screenshot({path:info.outputPath('matte-left-right.png')});
  }else{
   await expect(upper).toBeHidden();
   await expect(right).toBeHidden();
  }
 }
 await bootChat(page);
 await expect(grip).toBeVisible();
 await expect(matte).toHaveAttribute('data-motif',motif!);
 await expect(page.locator('.chat-page .input-row input')).toBeEnabled();
});

test('web keeps the title art unselectable without a desktop drag strip',async({page})=>{
 await openApp(page);
 await expect(page.locator('.desktop-window-grip')).toBeHidden();
 await expect(page.locator('.desktop-stage-matte')).toHaveCount(0);
 await expect(page.locator('.title-brand')).toHaveCSS('user-select','none');
 await expect(page.locator('img.title-presence')).toHaveAttribute('draggable','false');
});

test('native fullscreen removes the drag strip and its inset, then restores both',async({page,baseURL})=>{
 await page.addInitScript(baseUrl=>{
  const state={mode:'chat' as const,clickThrough:false,fullscreen:false};
  window.momoDesktop={
   getRuntime:async()=>({baseUrl,token:'isolated-titlebar'}),
   getWindowState:async()=>({...state}),
   setWindowMode:async mode=>({...state,mode}),
   onWindowStateChanged:listener=>{
    const change=(event:Event)=>{
     state.fullscreen=(event as CustomEvent<boolean>).detail;
     listener({...state});
    };
    window.addEventListener('test-native-fullscreen',change);
    return()=>window.removeEventListener('test-native-fullscreen',change);
   },
  };
 },baseURL!);
 await page.setViewportSize({width:1280,height:720});
 await openApp(page);
 const bar=page.locator('.desktop-window-titlebar');
 const grip=page.locator('.desktop-window-grip');
 const matte=page.locator('.desktop-stage-matte');
 const stage=page.locator('.app-stage');
 await expect(bar).toBeVisible();
 const setFullscreen=(fullscreen:boolean)=>page.evaluate(value=>
  window.dispatchEvent(new CustomEvent('test-native-fullscreen',{detail:value})),fullscreen);
 await setFullscreen(true);
 await expect(bar).toBeHidden();
 await expect(matte).toHaveCSS('top','0px');
 expect(await stage.boundingBox()).toEqual({x:0,y:0,width:1280,height:720});
 await setFullscreen(false);
 await expect(grip).toBeVisible();
 await expect(grip).toHaveAttribute('data-tauri-drag-region','true');
 await expect(grip).toHaveCSS('app-region','drag');
 await expect(matte).toHaveCSS('top','32px');
});

test('the grip finishes a missed short drag only once and drops cancelled gestures', async ({page,baseURL}) => {
  const moves: [number, number][] = [];
  await page.exposeFunction('recordDrag', (x:number, y:number) => moves.push([x,y]));
  await page.addInitScript(baseUrl => {
    const log = window as unknown as {recordDrag(x:number, y:number):Promise<void>};
    window.momoDesktop = {
      getRuntime: async () => ({baseUrl,token:'isolated-titlebar'}),
      getWindowState: async () => ({mode:'chat', clickThrough:false}),
      setWindowMode: async mode => ({mode, clickThrough:false}),
      onWindowStateChanged: () => () => {},
      finishTitleDrag: (dx,dy) => log.recordDrag(dx,dy),
    };
  },baseURL!);
  await openApp(page);
  const grip = page.locator('.desktop-window-grip');
  await expect(grip).toBeVisible();
  // The browser fixture never moves its native window. A release outside the
  // 32px strip must deliver the entire displacement in logical coordinates.
  const drag = async (y:number, cancel?:string) => {
    await page.mouse.move(480,y);
    await page.mouse.down();
    if (cancel) await page.evaluate(type => window.dispatchEvent(new Event(type)),cancel);
    await page.mouse.move(530,y+42);
    await page.mouse.up();
  };
  await page.mouse.click(480,16,{clickCount:2});
  await drag(70);
  await drag(16,'blur');
  await drag(16,'resize');
  await drag(16,'pointercancel');
  await drag(16);
  await expect.poll(() => moves).toEqual([[50,42]]);
});
