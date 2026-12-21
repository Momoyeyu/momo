import {test, expect} from "./fixtures";
import {bootChat, readState, writeState, useStateRestore} from "./helpers";
import {phoneEvents} from "./phoneEvents";

test.afterEach(useStateRestore());

const cases = [
  {lang:"zh", log:"记录", reply:"引用", file:"文件", sticker:"表情包"},
  {lang:"en", log:"History", reply:"Reply", file:"File", sticker:"Sticker"},
  {lang:"ja", log:"履歴", reply:"返信", file:"ファイル", sticker:"スタンプ"},
];

for (const {lang, log, reply, file, sticker} of cases) {
  test("QQ keeps player words literal in previews, bubbles and history (" + lang + ")", async ({page, request}) => {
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
    await page.route("**/api/phone?**", async route => {
      const selected = new URL(route.request().url()).searchParams.has("peer");
      await route.fulfill({json:{
        ...events.version, accountKey:"10001", pending:0, operations:[], draft:null, activity:null,
        apps:[{id:"momo-qq",provider:"qq",name:"QQ",enabled:true,pending:0}],
        conversations:[{id:"20002",name:contact,kind:"private",pending:0,
          preview:outgoing.text,previewParts:outgoing.displayParts}],
        messages:selected ? [incoming,outgoing] : [],hasMore:false,nextBefore:null,
      }});
    });
    await page.route("**/api/life/history**", route=>route.fulfill({json:{
      messages:[{...incoming,eventId:"in",runId:"run",seq:1,role:"user",source:"qq",peerId:"20002",at:"t"}],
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
    await expect(phone.locator(".phone-message p")).toHaveText([expected, "[" + sticker + "]"]);
    await page.locator(".phone-toggle").click();
    await page.getByRole("button",{name:log,exact:true}).click();
    const record = page.locator('.bl-item[data-run-id="run"]');
    await expect(record.locator(".bl-name")).toContainText(contact);
    await expect(record.locator(".bl-text")).toHaveText(expected);
  });
}
