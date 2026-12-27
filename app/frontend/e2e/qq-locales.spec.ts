import {test, expect} from "./fixtures";
import {bootChat, readState, writeState, useStateRestore} from "./helpers";
import {phoneEvents} from "./phoneEvents";

test.afterEach(useStateRestore());

const cases = [
  {lang:"zh", log:"记录", reply:"引用", file:"文件", sticker:"表情包", record:"聊天记录", photo:"图片"},
  {lang:"en", log:"History", reply:"Reply", file:"File", sticker:"Sticker", record:"Chat history", photo:"Image"},
  {lang:"ja", log:"履歴", reply:"返信", file:"ファイル", sticker:"スタンプ", record:"チャット履歴", photo:"画像"},
];

for (const {lang, log, reply, file, sticker, record:label, photo} of cases) {
  test("QQ keeps player words literal in previews, bubbles and history (" + lang + ")", async ({page, request},info) => {
    const state = await readState(request);
    Object.assign(state.settings.general, {lang, chatLang:"auto", phonePresentation:"closed", voiceInput:false});
    await writeState(request, state);
    const events = await phoneEvents(page, request);
    const contact = "Rain [表情包]";
    const original = "「[QQ表情包]」{name}$&";
    const filename = "旅行 [文件].pdf";
    const incoming = {id:"in", speaker:"20002", speakerName:contact, direction:"in", status:"observed",
      text:"[QQ回复引用]" + original + "[文件: " + filename + "]",
      displayParts:[{type:"quote"}, original, {type:"file", detail:filename}]};
    const outgoing = {id:"out", speaker:"momo", direction:"out", status:"delivered",
      text:"[QQ表情包]", displayParts:[{type:"sticker"}]};
    const expected = "[" + reply + "]" + original + "[" + file + ": " + filename + "]";
    const lines = "\n› Rin · Meet by the blue gate.\n› Mia · ";
    const shared = {...incoming,id:"shared",text:"[QQ转发消息]",
      displayParts:[{type:"forward_record"}, lines, {type:"quoted_image"}, "\n…"]};
    const preview = "[" + label + "]" + lines + "[" + photo + "]\n…";
    await page.route("**/api/phone?**", async route => {
      const selected = new URL(route.request().url()).searchParams.has("peer");
      await route.fulfill({json:{
        ...events.version, accountKey:"10001", pending:0, operations:[], draft:null, activity:null,
        apps:[{id:"momo-qq",provider:"qq",name:"QQ",enabled:true,pending:0}],
        conversations:[{id:"20002",name:contact,kind:"private",pending:0,
          preview:outgoing.text,previewParts:outgoing.displayParts}],
        messages:selected ? [incoming,shared,outgoing] : [],hasMore:false,nextBefore:null,
      }});
    });
    await page.route("**/api/life/history**", route=>route.fulfill({json:{
      messages:[
        {...incoming,eventId:"in",runId:"prior",seq:1,role:"user",source:"qq",peerId:"20002",at:"t"},
        {...shared,eventId:"shared",runId:"run",seq:2,role:"user",source:"qq",peerId:"20002",at:"t1"},
        {...outgoing,eventId:"qq-send:out",runId:"run",seq:2,role:"assistant",source:"qq",peerId:"20002",at:"u"},
        {eventId:"text",runId:"run",seq:3,role:"assistant",source:"qq",peerId:"20002",at:"v",text:"Here!"},
      ],
      hasMore:false,nextBefore:null,
    }}));
    await bootChat(page);
    await page.locator(".phone-toggle").click();
    const phone = page.locator(".phone-surface");
    await phone.getByRole("button",{name:"QQ",exact:true}).click();
    const conversation = phone.locator(".phone-conversation");
    await expect(conversation.locator("strong")).toHaveText(contact);
    await expect(conversation.locator("span")).toHaveText("[" + sticker + "]");
    await conversation.click();
    await expect(phone.locator(".phone-message p")).toHaveText([expected, preview, "[" + sticker + "]"]);
    await page.screenshot({path:info.outputPath(`qq-quoted-${lang}.png`)});
    await page.locator(".phone-toggle").click();
    await page.getByRole("button",{name:log,exact:true}).click();
    const record = page.locator('.bl-item[data-run-id="run"]');
    await expect(record.first().locator(".bl-name")).toContainText(contact);
    await expect(page.locator('.bl-item[data-run-id="prior"] .bl-text')).toHaveText(expected);
    await expect(record.locator(".bl-text")).toHaveText([preview, "[" + sticker + "]", "Here!"]);
    await page.screenshot({path:info.outputPath(`history-quoted-${lang}.png`)});
  });
}


test("outgoing-only QQ history pages survive refresh without switching peer or losing labels", async ({page,request})=>{
  const state = await readState(request);
  Object.assign(state.settings.general,{lang:"en",phonePresentation:"closed",voiceInput:false});
  await writeState(request,state);
  const events=await phoneEvents(page,request);
  const requests: string[] = [];
  let refreshed=false;
  await page.route("**/api/phone?**",async route=>{
    const params=new URL(route.request().url()).searchParams;
    const peer=params.get("peer");
    const cursor=params.get("beforeSend");
    if(cursor) requests.push([peer,params.get("before"),cursor].join("/"));
    const index=cursor==="older:2" ? 2 : cursor==="older:1" ? 1 : refreshed ? 4 : 3;
    const message={id:"sent-"+index, at:String(index),direction:"out",speaker:"momo",status:"delivered",
      displayParts:[{type:"face",id:String(index)}], text:"[QQ表情 #"+index+"]"};
    await route.fulfill({json:{...events.version,accountKey:"10001",pending:0,operations:[],draft:null,
      apps:[{id:"momo-qq",provider:"qq",name:"QQ",enabled:true,pending:0}],
      conversations:[{id:"20002",name:"Rain",kind:"private",pending:0,preview:"QQ"}],
      messages:peer?[message]:[], hasMore:index>1,nextBefore:index>1?0:null,
      nextOutgoing:index>1?"older:"+(index-1):undefined}});
  });
  await bootChat(page);
  await page.locator(".phone-toggle").click();
  const phone = page.locator(".phone-surface");
  await phone.getByRole("button",{name:"QQ",exact:true}).click();
  await phone.locator(".phone-conversation").click();
  const earlier=phone.locator(".phone-earlier"), bubbles=phone.locator(".phone-message p");
  await earlier.click();
  await expect(bubbles).toHaveText(["[Emoji #2]","[Emoji #3]"]);
  refreshed=true;
  await events.changed("conversation");
  await expect(bubbles).toHaveCount(3);
  await earlier.click();
  await expect(bubbles).toHaveText(["[Emoji #1]","[Emoji #2]","[Emoji #3]","[Emoji #4]"]);
  await expect(earlier).toHaveCount(0);
  expect(requests).toEqual(["20002/0/older:2","20002/0/older:1"]);
});
