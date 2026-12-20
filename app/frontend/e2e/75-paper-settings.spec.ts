import {test,expect,type Page} from "./fixtures";
import {zh} from "../src/i18n/zh";
import {en} from "../src/i18n/en";
import {ja} from "../src/i18n/ja";
import {defaults} from "../src/lib/settingsSchema";
import {openTab} from "./helpers";

const note = {id:"a", createdAt:"2026-11-02T16:00:00Z",content:"星期六，和你去坐船。",pinned:false};

async function profile(page:Page,lang:"zh"|"en"|"ja" = "zh") {
  const state = defaults();
  state.settings.general.lang=lang;
  state.settings.llm={url:"https://fixture.invalid",model:"fixture",key:""};
  await page.route('**/api/state', r=>r.fulfill({json:state}));
  await page.route('**/api/intro',r=>r.fulfill({json:{phase:"completed",configurationValid:true}}));
  await page.route('**/api/mods',r=>r.fulfill({json:{mods:[]}}));
}

for(const lang of ["zh","en","ja"] as const) {
  const copy={zh,en,ja}[lang];
  test(`memory and mod pages distinguish first use from an empty search in ${lang}`,async({page},info)=>{
    await profile(page,lang);
    await page.route("**/api/memories", r=>r.fulfill({json:[]}));
    for (const [width,height] of [[1280,800],[640,360]]) {
      await page.setViewportSize({width,height});
      await openTab(page,copy.config.data);
      await page.getByRole("button",{name:copy.config.memoriesAction,exact:true}).click();
      const panel=page.locator(".mem-panel");
      await expect(panel).toContainText(copy.memory.first);
      await expect(panel).not.toContainText(copy.memory.empty);
      await expect(panel.locator(".list-pager")).toHaveCount(0);
      await expect(panel.locator(".blank-page")).toBeInViewport();
      await page.screenshot({path:info.outputPath(`memory-${lang}-${width}.png`)});
      const search=panel.getByRole('searchbox');
      await search.fill("   ");
      await expect(panel).toContainText(copy.memory.first);
      await search.fill("不存在的词");
      await expect(panel).toContainText(copy.memory.empty);
      await page.screenshot({path:info.outputPath(`filter-${lang}-${width}.png`)});
      await panel.getByRole("button",{name:copy.common.clearSearch,exact:true}).click();
      await expect(search).toHaveValue("");
      await expect(search).toBeFocused();
      const add=panel.getByRole("button",{name:copy.memory.newTitle,exact:true});
      await expect(add).not.toHaveCSS("background-color","rgba(0, 0, 0, 0)");
      await add.click();
      await expect(page.locator(".add-field")).toBeFocused();
      await expect(page.getByRole("dialog")).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(add).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await page.locator("[aria-controls=config-customize]").click();
      await page.getByRole('button',{name:copy.modManager.manageLibrary,exact:true}).click();
      const dialog=page.locator(".mod-library");
      await expect(dialog.locator(".blank-page")).toContainText(copy.modManager.findHint);
      expect(await dialog.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({path:info.outputPath(`library-${lang}-${width}.png`)});
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }
  });
}

test("recover a read, keep a failed draft, retry once and restore the original control",async({page},info)=>{
  await profile(page);
  const notes=[note];
  let reads=0, writes=0;
  await page.route("**/api/memories",async r=>{
    if(r.request().method()==="POST"){
      const payload=r.request().postDataJSON();
      if(++writes===1)return r.fulfill({status:503});
      notes.unshift({...note,id:"b",...payload});
      return r.fulfill({status:201,json:notes[0]});
    }
    return ++reads===1 ? r.fulfill({status:503}) : r.fulfill({json:notes});
  });
  await openTab(page, "数据");
  await page.getByRole("button",{name:zh.config.memoriesAction}).click();
  const panel=page.locator(".mem-panel");
  await expect(panel.getByRole("alert")).toContainText(zh.memory.readFailed);
  await expect(panel).not.toContainText(zh.memory.first);
  await panel.getByRole("button",{name:zh.meeting.reload}).click();
  await expect(panel).toContainText(note.content);
  await panel.getByRole("searchbox").fill("找不到");
  const add=panel.getByRole("button",{name:zh.memory.newTitle});
  await add.click();
  const draft=page.locator('.add-field');
  await draft.fill('明早一起去买票。');
  await page.locator(".mem-pinopt .mem-pinicon").click();
  const save=page.locator('.add-modal').getByRole("button",{name:zh.common.save});
  await save.click();
  await expect(page.locator('.add-modal').getByRole('alert')).toContainText(zh.memory.loadFailed);
  await expect(draft).toHaveValue('明早一起去买票。');
  await expect(page.locator('.mem-pinopt .mem-pinicon')).toHaveAttribute('aria-pressed','true');
  await page.screenshot({path:info.outputPath("save-error.png")});
  expect(writes).toBe(1);
  await save.click();
  await expect(panel.locator('.memory-leaf[data-pinned=true]')).toContainText("去买票");
  await expect(panel.getByRole("searchbox")).toHaveValue("");
  await expect(add).toBeFocused();
  expect(writes).toBe(2);
});

test('failed edits stay editable and search recovers when editing ends', async({page})=>{
  await profile(page);
  await page.route("**/api/memories", r=>r.fulfill({json:[note]}));
  await page.route("**/api/memories/a",r=>r.fulfill({status:409}));
  await openTab(page,"数据");
  await page.getByRole("button",{name:zh.config.memoriesAction}).click();
  const panel=page.locator('.mem-panel');
  await panel.getByRole('button',{name:'编辑'}).click();
  const field=panel.locator('textarea');
  await field.fill("补上一张船票");
  await panel.getByRole('button',{name:'保存'}).click();
  await expect(panel.getByRole('alert')).toContainText(zh.memory.duplicate);
  await expect(field).toHaveValue("补上一张船票");
  await panel.getByRole('button',{name:'取消'}).click();
  await expect(panel.getByRole('searchbox')).toBeEnabled();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await expect(panel).toContainText(note.content);
});
