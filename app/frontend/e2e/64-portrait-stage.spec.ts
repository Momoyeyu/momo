import {test,expect,type Page} from "./fixtures";
import {bootChat, openExtensionTab, readState, useStateRestore, writeState} from "./helpers";
import {activeAvatar, presentation} from "./helpers/runtime";
import {defaults} from "../src/lib/settingsSchema";
import {facePlate, gesturePlate} from "../src/portraits/cast";

const restore = useStateRestore();
test.afterEach(restore);
const actor = (page:Page) => page.locator(".live2d-canvas");

async function library(page: Page) {
  await openExtensionTab(page,"Live2D");
  await expect(page.locator(".avatar-row")).toHaveCount(3);
}

async function choose(page: Page, id: string) {
  const button = page.locator('[data-appearance="' + id + '"] .list-ops .icon-btn').first();
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed","true");
  await expect(actor(page)).toHaveCount(1);
  await expect(actor(page)).toHaveAttribute("data-avatar",id);
}

async function fixture(page: Page, id = "momo-k1") {
  const state = defaults();
  state.avatarId = id;
  state.settings.llm = {url:"https://fixture.test",key:"",model:"fixture"};
  Object.assign(state.settings.general,{lang:"zh",voiceInput:false,phonePresentation:"closed",voiceMuted:true,
    textSpeed:30,sentenceSpeed:70,chatCloseUp:true});
  await page.route("**/api/state", r => r.fulfill({json:state}));
  await page.route("**/api/intro", r=>r.fulfill({json:{phase:"completed",languageConfirmed:true,configurationValid:true}}));
  await page.route("**/api/meeting**", r=>r.fulfill(r.request().url().endsWith("/leave")?{status:204}:{json:{
    leaseId:"art",epoch:1,expiresIn:600,activation:"active",focus:false,phonePaused:false,busy:false,activity:null,
  }}));
  await page.route("**/api/onboarding", r=>r.fulfill({json:{stage:"completed",configured:true}}));
  await page.route("**/api/life/history**", r=>r.fulfill({json:{summary:"",messages:[],hasMore:false,nextBefore:null}}));
  await page.route("**/api/life/ack", r=>r.fulfill({status:204}));
  await page.route("**/api/chat/interrupt", r=>r.fulfill({status:204}));
  await page.route("**/api/phone?**", r=>r.fulfill({json:{
    apps:[],accountKey:"",pending:0,conversations:[],messages:[],operations:[],hasMore:false,nextBefore:null,activity:null,
  }}));
  await page.route("**/api/memories", r=>r.fulfill({json:[
    {id:"first",content:"答应了下次和你一起去看海。",createdAt:"2026-10-21T12:00:00Z",pinned:true}
  ]}));
}

test("registers the new default in an isolated old profile, preserves K2 and lets the player switch back",async({page,request}, info)=>{
  const old = await readState(request);
  const hiyori={...defaults().avatars[2],resources:{expressions:[],motions:[]}};
  const patches: unknown[]=[];
  await writeState(request,{...old,avatars:[hiyori],avatarId:"builtin"});
  const requests:string[]=[];
  page.on("request",req=>{
    if (/\/portraits\/|cubism|\/live2d\/hiyori\//i.test(req.url())) requests.push(new URL(req.url()).pathname);
    if (req.method()==="PATCH" && new URL(req.url()).pathname==="/api/state") patches.push(req.postDataJSON());
  });
  await page.goto("/");
  await expect(actor(page)).toHaveAttribute("data-avatar","momo-k1");
  await expect(actor(page)).toHaveCSS("opacity","0");
  expect(requests.filter(url=>url.includes("/portraits/") && url.endsWith(".webp"))).toEqual(["/portraits/k1/listen.webp"]);
  expect(requests.filter(url=>/live2dcubismcore|\.model3/.test(url))).toEqual([]);
  expect((await readState(request)).avatarId).toEqual("momo-k1");
  expect(patches).toHaveLength(1);
  expect(Object.keys(patches[0] as object).sort()).toEqual(["avatarId","avatars"]);
  await library(page);
  for (const name of ["momo · K1", "momo · K2","Hiyori"]) {
    const row = page.locator(".avatar-row").filter({hasText:name});
    await expect(row).toBeVisible();
    await expect.poll(()=>row.locator("img").evaluate((img: HTMLImageElement)=>img.naturalWidth)).toBeGreaterThan(0);
  }
  await page.screenshot({path:info.outputPath("portraits.png")});
  await choose(page,"momo-k2");
  await expect.poll(async()=>(await readState(request)).avatarId).toBe("momo-k2");
  await page.reload();
  await expect(actor(page)).toHaveAttribute("data-avatar","momo-k2");
  await library(page);
  await choose(page,"builtin");
  await expect.poll(async()=>(await readState(request)).avatarId).toBe("builtin");
  await page.reload();
  await expect(actor(page)).toHaveAttribute("data-avatar","builtin");
  await expect(actor(page)).toHaveAttribute("data-renderer","cubism");
  await library(page);
  await choose(page,"momo-k1");
  await expect.poll(async()=>(await readState(request)).avatarId).toBe("momo-k1");
  expect(patches).toHaveLength(4);
});

for (const id of ["momo-k1","momo-k2"]) {
  test(id+" plays every expression and prop, the resource editor returns to the selected actor", async({page},info)=>{
    await page.emulateMedia({reducedMotion:"reduce"});
    const selected = id === "momo-k1" ? "momo-k2" : "momo-k1";
    await fixture(page,selected);
    await page.goto("/#/settings");
    await library(page);
    await page.locator('[data-appearance="'+id+'"] .avatar-row').click();
    const dialog = page.getByRole("dialog").last();
    await expect(actor(page)).toHaveAttribute("data-avatar",id);
    await expect(dialog.locator("canvas")).toHaveCount(1);
    await expect(dialog.locator(".avatar-res-row")).toHaveCount(6);
    for (const [key,plate] of Object.entries(facePlate)) {
      await dialog.locator('[data-resource-id="'+key+'"] .resource-play').click();
      await expect(actor(page)).toHaveAttribute("data-plate",plate);
      await expect(dialog.getByTestId("performance-face")).toHaveText(key);
      expect(await activeAvatar(page)).toBe(selected);
    }
    await dialog.getByRole("button",{name:/动作\s*3/}).click();
    for (const [key,plate] of Object.entries(gesturePlate)) {
      await dialog.locator('[data-resource-id="'+key+'"] .resource-play').click();
      await expect(actor(page)).toHaveAttribute("data-plate",plate);
      await expect(dialog.getByRole("progressbar")).toHaveAttribute("data-state","playing");
    }
    await dialog.getByRole("button",{name:"全身"}).click();
    await page.screenshot({path:info.outputPath(id+"-preview.png")});
    await dialog.getByRole("button",{name:"恢复自然"}).click();
    await expect(actor(page)).toHaveAttribute("data-plate","listen");
    await page.keyboard.press("Escape");
    await expect(dialog.locator("canvas")).toHaveCount(0);
    await expect(actor(page)).toHaveCount(1);
    await expect(actor(page)).toHaveAttribute("data-avatar",selected);
    await expect.poll(()=>presentation(page).then(s=>s?.avatarId)).toBe(selected);
  });

  test(id+" renders on cue, audio playback releases the mouth, phone returns to the original shot",async({page},info)=>{
    await fixture(page,id);
    await page.emulateMedia({reducedMotion:"reduce"});
    await page.setViewportSize({width:1440,height:810});
    let stageURL="";
    page.on("request", request=>{
      if(new URL(request.url()).pathname==="/src/live2d/stage.ts") stageURL=request.url();
    });
    await page.clock.setFixedTime(new Date("2026-11-06T13:10:00Z"));
    let valid=false;
    const line="今天回来的时候，你猜我看见了什么？";
    await page.route("**/api/chat",route=>{
      const {presentation:p}=route.request().postDataJSON();
      valid = p.avatarId===id && p.expressions.length===6 && p.motions.length===3;
      const event={t:"sentence",no:0,text:line,at:"",cues:[
        {id:"cheer",offset:0,expression:{name:"happy",intensity:.8}},
        {id:"question",offset:8,expression:{name:"curious",intensity:.9}}
      ]};
      return route.fulfill({contentType:"text/event-stream",body:'data: '+JSON.stringify(event)+'\n\ndata: {"t":"done"}\n\n'});
    });
    await bootChat(page);
    await expect(actor(page)).toHaveAttribute("data-avatar",id);
    await expect(actor(page)).toHaveAttribute("data-plate","listen");
    await page.screenshot({path:info.outputPath(id+"-chat.png")});
    const mouth=async(value:number,active:boolean)=>page.evaluate(async([url,v,a])=>{
      (await import(url)).getStage().setMouthOpen(v,a);
    },[stageURL,value,active] as const);
    const pixels=()=>actor(page).evaluate((node: HTMLCanvasElement)=>{
      const ctx=node.getContext("2d")!;
      const img=ctx.getImageData(node.width*.4,node.height*.3,node.width*.2,node.height*.3);
      return img.data.reduce((s,p)=>s+p,0);
    });
    const base=await pixels();
    expect(base).toBeGreaterThan(1e6);
    await mouth(1,true);
    await expect.poll(pixels).not.toBe(base);
    await mouth(0,false);
    await expect.poll(pixels).toBe(base);
    await actor(page).click({position:{x:88,y:170}});
    await expect(actor(page)).toHaveAttribute("data-plate","listen");
    await actor(page).click({position:{x:724,y:285}});
    await expect(actor(page)).toHaveAttribute("data-plate","letter");
    await expect(actor(page)).toHaveAttribute("data-plate","listen");
    await page.locator(".input-row input").fill("今天有什么好事？");
    await page.locator(".input-row input").press("Enter");
    await expect(actor(page)).toHaveAttribute("data-plate","happy");
    expect(valid).toBe(true);
    await expect(actor(page)).toHaveAttribute("data-plate","ear");
    await page.screenshot({path:info.outputPath(id+"-ear.png")});
    await expect(page.locator(".subtitle")).toHaveText(line);
    await expect(actor(page)).toHaveAttribute("data-plate","listen");
    await page.locator(".phone-toggle").click();
    await page.locator(".phone-app[data-app=notebook]").click();
    await expect(actor(page)).toHaveAttribute("data-plate","notes");
    await page.screenshot({path:info.outputPath(id+"-journal.png")});
    await page.locator(".phone-close").click();
    await expect(actor(page)).toHaveAttribute("data-plate","listen");
    await page.locator(".chat-toolbar .tb-framing").click();
    for(const [width,height] of [[1440,810],[800,450],[640,360]]){
      await page.setViewportSize({width,height});
      await expect.poll(()=>actor(page).evaluate((c:HTMLCanvasElement)=>c.width)).toBe(width);
      await page.screenshot({path:info.outputPath(id+"-full-"+width+".png")});
    }
  });
}

test("missing and delayed plates cannot block chat or replace a later appearance",async({page})=>{
  await fixture(page);
  let release!:()=>void;
  const held = new Promise<void>(resolve=>{release=resolve;});
  let delayed=false;
  await page.route("**/portraits/k2/listen.webp", async r=>{delayed=true;await held;await r.continue();});
  await library(page);
  await page.locator('[data-appearance="momo-k2"] .list-ops .icon-btn').click();
  await expect.poll(()=>delayed).toBe(true);
  await choose(page,"momo-k1");
  release();
  await page.waitForTimeout(100);
  await expect(actor(page)).toHaveAttribute("data-avatar","momo-k1");
  await expect(actor(page)).toHaveCount(1);
  await page.unroute("**/portraits/k2/listen.webp");
  await page.route("**/portraits/k1/listen.webp", r=>r.abort());
  await page.reload();
  await expect(actor(page)).toHaveAttribute("data-avatar","momo-k2");
  expect(await activeAvatar(page)).toBe("momo-k1");
  await expect(page.locator("#startup")).toHaveCount(0);
});


test("the full figure and dialogue agree across fractional window heights", async ({page}, info) => {
  await fixture(page);
  await bootChat(page);
  await page.locator(".chat-toolbar .tb-framing").click();
  await expect(actor(page)).toHaveAttribute("data-shot","full");
  let lastX = 0;
  for(const [width,height] of [[1104,620],[1103,621],[1104,621],[1104,620],[640,360],[1280,720],[1440,810]]){
    await page.setViewportSize({width,height});
    await expect.poll(()=>actor(page).evaluate((c:HTMLCanvasElement)=>c.height)).toBe(Math.round(Math.min(height,width*9/16)));
    const box = await actor(page).evaluate((canvas:HTMLCanvasElement)=>{
      const {width:w,height:h}=canvas;
      const data=canvas.getContext("2d")!.getImageData(0,0,w,h).data;
      let left=w,right=0,bottom=0;
      for(let y=0;y<h;y++)for(let x=0;x<w;x++){
        if(data[(y*w+x)*4+3]>155){left=Math.min(x,left);right=Math.max(x,right);bottom=y;}
      }
      const pos=canvas.getBoundingClientRect();
      const dialog=document.querySelector(".dialog-box")!.getBoundingClientRect();
      return {x:(left+right)/2, gap:Math.max(dialog.top-pos.top-bottom,dialog.left-pos.left-right)};
    });
    expect(box.gap).toBeGreaterThan(0);
    if(height===620||height===621){
      if(lastX) expect(Math.abs(box.x-lastX)).toBeLessThan(5);
      lastX=box.x;
    }
    await page.screenshot({path:info.outputPath("full-"+width+"x"+height+".png")});
  }
});
