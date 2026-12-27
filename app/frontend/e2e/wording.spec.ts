import {test, expect, type Page, type APIRequestContext} from './fixtures';
import {bootChat} from './helpers';
import {IsolatedMeeting} from './helpers/meeting';
import {mockEnabledMod} from './mod-fixtures';
import {zh} from '../src/i18n/zh';
import {en} from '../src/i18n/en';
import {ja} from '../src/i18n/ja';

const dictionaries = {zh, en, ja};

async function localizedTitle(page: Page, request: APIRequestContext, lang: string, mod?: 'Minecraft' | 'QQ') {
  const state = await (await request.get('/api/state')).json();
  Object.assign(state.settings.general, {lang, chatLang:'auto'});
  await page.route('**/api/state', route => route.fulfill({json:state}));
  await page.route('**/api/intro', route => route.fulfill({json:{phase:'completed',configurationValid:true}}));
  if (mod) await mockEnabledMod(page,mod);
  await page.goto('/#/title');
  await expect(page.locator('#startup')).toHaveCount(0,{timeout:30_000});
}

for (const [lang, words] of Object.entries(dictionaries)) {
  test(`notebook dates stay on one line in ${lang}`, async ({page,request})=>{
    const state = await (await request.get('/api/state')).json();
    Object.assign(state.settings.general, {lang,phonePresentation:'closed',phoneTimeZone:'Asia/Tokyo'});
    await page.route('**/api/state', route=>route.fulfill({json:state}));
    await page.route('**/api/intro', route=>route.fulfill({json:{phase:'completed',configurationValid:true}}));
    const notes = Array.from({length:12},(_,i)=>({
      id:String(i),content:'Sora',pinned:false,createdAt:new Date(Date.UTC(2026,i,27,18)).toISOString(),
    }));
    await page.route('**/api/memories',route=>route.fulfill({json:notes}));
    await bootChat(page);
    await page.locator('.phone-toggle').click();
    await page.locator('.phone-app[data-app=notebook]').click();
    const dates = page.locator('.phone-notes > h3');
    await expect(dates).toHaveCount(12);
    await expect(dates.nth(1)).toHaveText(lang==='en'?'Nov 28, 2026':'2026年11月28日');
    await page.evaluate(()=>document.fonts.ready);
    for(const width of [640,960,1280]){
      await page.setViewportSize({width,height:width*9/16});
      const broken = await dates.evaluateAll(nodes=>nodes.filter(node=>{
        const range=document.createRange();
        range.selectNodeContents(node);
        return range.getClientRects().length!==1 || node.scrollWidth>node.clientWidth+1;
      }).map(node=>node.textContent));
      expect(broken).toEqual([]);
    }
  });

  test(`quotation marks follow the interface language in ${lang}`, async ({page,request}) => {
    await localizedTitle(page, request, lang);
    // Adjacent CJK punctuation can be kerned to half its nominal advance.
    // Measure each mark alone and leave the renderer in its original state.
    const widths = await page.locator('#root').evaluate(async root => {
      const sample = document.createElement('span');
      sample.style.cssText = 'position:fixed;visibility:hidden;font-size:100px;letter-spacing:0;white-space:pre';
      root.append(sample);
      try {
        const style = getComputedStyle(sample);
        const marks = '‘’“”';
        await document.fonts.load(style.font, marks);
        return [...marks].map(mark => {
          sample.textContent = mark;
          return sample.getBoundingClientRect().width / parseFloat(style.fontSize);
        });
      } finally {
        sample.remove();
      }
    });
    expect(Math.min(...widths)).toBeGreaterThan(0);
    if (lang === 'zh') expect(Math.min(...widths)).toBeGreaterThan(0.8);
    else {
      expect(widths[1]).toBeLessThan(0.45);
      expect(Math.max(...widths)).toBeLessThan(0.65);
    }
  });

  test(`localized title buttons and an uncut world picker in ${lang}`, async ({page,request}) => {
    await page.route('**/api/minecraft/sessions', route => route.fulfill({json:{sessions:[]}}));
    await localizedTitle(page, request, lang, 'Minecraft');
    const menu=page.locator('.title-menu');
    await expect(menu.locator('[data-intro=boot]')).toHaveAccessibleName(words.title.start);
    await expect(menu.locator('[data-intro=settings]')).toHaveAccessibleName(words.title.config);
    await expect(menu.locator('.mi-hint')).toHaveText(['boot','config']);
    await menu.getByRole('button',{name:words.title.config,exact:true}).click();
    await page.getByRole('button',{name:words.modManager.manageLibrary,exact:true}).click();
    await page.getByRole('button',{name:words.modManager.configureName.replace('{name}','Minecraft'),exact:true}).click();
    const dialog=page.getByRole('dialog',{name:words.minecraft.title,exact:true});
    const label=dialog.locator('.sel-face > span:first-child');
    await expect(label).toHaveText(words.minecraft.selectSession);
    await page.evaluate(()=>document.fonts.ready);
    for(const width of [640,960,1280]) {
      await page.setViewportSize({width,height:width*9/16});
      await expect(label).toBeVisible();
      expect(await label.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
    }
  });

  test(`QQ number hints fit the input itself in ${lang}`,async ({page,request})=>{
    await localizedTitle(page,request,lang,'QQ');
    await page.locator('[data-intro=settings]').click();
    await page.getByRole('button',{name:words.modManager.manageLibrary,exact:true}).click();
    await page.getByRole('button',{name:words.modManager.configureName.replace('{name}','QQ'),exact:true}).click();
    const dialog=page.getByRole('dialog',{name:words.social.modalTitle.replace('{provider}','QQ'),exact:true});
    await dialog.locator('#social-tab-permissions').click();
    await dialog.getByRole('button',{name:words.social.more,exact:true}).click();
    const fields=dialog.locator('.social-contact-add input');
    await expect(fields).toHaveCount(3);
    for(const [label,hint] of [
      [words.social.allowlistIds,words.social.contactPlaceholder],
      [words.social.groupIds,words.social.groupPlaceholder],
      [words.social.proactiveRecipients,words.social.contactPlaceholder],
    ]){
      await expect(dialog.getByRole('textbox',{name:label,exact:true})).toHaveAttribute('placeholder',hint);
    }
    for(const width of [640,960,1280]){
      await page.setViewportSize({width,height:width*9/16});
      const overflow=await fields.evaluateAll(async inputs=>{
        await document.fonts.ready;
        const ctx=document.createElement('canvas').getContext('2d')!;
        return inputs.map(input=>{
          const style=getComputedStyle(input);
          const hint=getComputedStyle(input,'::placeholder');
          const label=input.getAttribute('placeholder')!;
          ctx.font=hint.font;
          ctx.letterSpacing=hint.letterSpacing==='normal'?'0px':hint.letterSpacing;
          const available=input.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
          return {label,available,needed:ctx.measureText(label).width};
        }).filter(({label,available,needed})=>!label||needed>available+0.5);
      });
      expect.soft(overflow,`${lang} at ${width}px`).toEqual([]);
    }
  });

  test(`compact labels and failed reference clips stay in ${lang}`, async ({page,request}) => {
    const state = await (await request.get('/api/state')).json();
    Object.assign(state.settings.general, {lang, chatLang:'auto', voiceInput:false});
    state.settings.tts.voice = '';
    state.settings.tts.voiceChoice = 'custom';
    await page.route('**/api/state', route => route.fulfill({json: state}));
    await page.route('**/api/intro', route => route.fulfill({json:{phase:'completed',configurationValid:true}}));
    let finish!: () => void;
    const pending = new Promise<void>(resolve => {finish = resolve;});
    await page.route('**/api/tts/ref', async route => {
      await pending;
      await route.fulfill({status:400,json:{detail:'文件为空'}});
    });
    await page.setViewportSize({width:640,height:360});
    await page.goto('/#/settings');
    const view = page.locator('.language-pair .sel-face').last().locator('span[title]');
    await expect(view).toHaveText(words.settings.langAuto);
    expect(await view.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.locator('[data-intro="tab-models"]').click();
    await page.getByRole('button',{name:words.config.ttsAction,exact:true}).click();
    const dialog = page.getByRole('dialog');
    const pick = dialog.locator('.row-btn');
    await expect(pick).toHaveText(words.settings.ttsUpload);
    const size = () => pick.evaluate(el => {
      const name = el.closest('.opt-ctl')!.querySelector('.ref-name')!;
      return {
        width: el.clientWidth, height: el.clientHeight, extra: el.scrollWidth - el.clientWidth,
        offset: el.getBoundingClientRect().x,
        nameWidth: name.clientWidth,
        nameOverflow: name.scrollWidth - name.clientWidth,
      };
    });
    const initial = await size();
    expect(initial.extra).toBeLessThanOrEqual(1);
    expect(initial.nameOverflow).toBeLessThanOrEqual(1);
    try {
      await dialog.locator('input[type=file]').setInputFiles({name:'empty.wav',mimeType:'audio/wav',buffer:Buffer.alloc(0)});
      await expect(pick).toHaveText(words.settings.ttsUploading);
      expect(await size()).toEqual(initial);
    } finally {
      finish();
    }
    await expect(dialog.getByRole('alert')).toHaveText(words.settings.refEmpty);
    await expect(pick).toBeEnabled();
    expect(await size()).toEqual(initial);
    expect(await dialog.getByRole('alert').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
    await page.locator('[data-intro="tab-data"]').click();
    await page.getByRole('button',{name:words.config.memoriesAction,exact:true}).click();
    await page.locator('.mem-panel .list-toolbar button').first().click();
    const pin = page.locator('.mem-pinopt').getByRole('button',{name:words.memory.pin,exact:true});
    await expect(pin).toHaveAttribute('aria-pressed','false');
    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed','true');
  });
}

for (const [locale, words, question, user, note] of [
  ['zh', zh, '我该怎么称呼你呀？', '叫我小星', '第一次见面，你让我叫你「小星」。'],
  ['en', en, 'What should I call you?', 'Call me Rain', 'When we met, you asked me to call you Rain.'],
  ['ja', ja, 'なんて呼んだらいい？', 'ユウって呼んで', '初めて会った日、「ユウ」って呼ぶことにした。'],
] as const) {
  test(`the first note is in the conversation language and survives switching away from ${locale}`, async ({page}, info) => {
    test.setTimeout(100_000);
    const meeting = new IsolatedMeeting();
    try {
      await page.setViewportSize({width:800,height:450});
      await meeting.attach(page, {configured:false, intro:true});
      await page.goto('/');
      await expect(page.locator('#startup')).toHaveCount(0, {timeout:30_000});
      const guide = page.locator('.intro-guide');
      const step = async (name: string) => {
        await expect(guide).toHaveAttribute('data-step', name);
        await expect(guide).toHaveAttribute('data-ready', 'true');
      };
      const control = (name:string) => page.locator('[data-intro="' + name + '"]');
      const proceed = guide.getByRole('button',{name:words.intro.continue, exact:true});
      await step('settings');
      await control('settings').click();
      await step('language');
      if (locale !== 'zh') {
        await control('language').locator('button').first().click();
        await page.getByRole('option',{name:words.settings.langs[locale], exact:true}).click();
      }
      await expect(guide).toContainText(words.intro.language);
      await proceed.click();
      await control('tab-models').click();
      await step('llm');
      const model = control('llm');
      await model.locator('input').first().fill('https://preview.test');
      await model.locator('input').nth(2).fill('test');
      await model.getByRole('button',{name:words.settings.test,exact:true}).click();
      await step('tts');
      await guide.getByRole('button',{name:words.intro.skip,exact:true}).click();
      await step('settings-back');
      await control('settings-back').click();
      await step('boot');
      await control('boot').click();
      await expect(page.locator('.subtitle')).toHaveText(question);
      const field=page.locator('.input-row input');
      await field.fill(user);
      await field.press('Enter');
      await step('chat-settings');
      await control('chat-settings').click();
      await control('tab-data').click();
      await step('name-pin');
      await expect(page.locator('.memory-leaf')).toContainText(note);
      const pin = control('name-pin');
      const cue = guide.locator('p').first();
      await expect(cue).toContainText(words.intro.pin);
      await expect(proceed).toBeDisabled();
      await pin.hover();
      await expect(page.getByRole('tooltip',{name:words.memory.pinTip})).toHaveCount(0);
      await pin.click();
      await expect(control('name-pin')).toHaveAttribute('aria-pressed','true');
      await expect(pin).toHaveAccessibleName(words.memory.pin);
      await expect(proceed).toBeEnabled();
      await expect(cue).toContainText(words.intro.pinned);
      await expect(cue).toBeInViewport({ratio:1});
      await expect(pin).toBeInViewport({ratio:1});
      await expect(cue).toContainText(words.intro.pinHelp);
      // The instruction and the protection note each fit one line.
      expect(await cue.evaluate(el => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))).toBeLessThan(2.1);
      await expect(page.getByRole('tooltip',{name:words.memory.pinTip})).toHaveCount(0);
      if (locale === 'zh') {
        await pin.click();
        await expect(cue).toContainText(words.intro.pin);
        await expect(proceed).toBeDisabled();
        await pin.click();
        await expect(cue).toContainText(words.intro.pinned);
      }
      await page.screenshot({path:info.outputPath('first-note-'+locale+'.png')});
      await proceed.click();
      await step('settings-back');
      await control('settings-back').click();
      await step('celebration');
      await expect(guide.locator('p')).toHaveText(words.intro.celebrate);
      await expect(guide).toBeInViewport({ratio:1});
      await page.screenshot({path:info.outputPath('complete-'+locale+'.png')});
      await guide.getByRole('button',{name:words.intro.confirm,exact:true}).click();
      await expect(guide).toHaveCount(0);
      await control('settings').click();
      await control('language').locator('button').first().click();
      const next=locale==='en'?'ja':'en';
      await page.getByRole('option',{name:words.settings.langs[next],exact:true}).click();
      await expect(page.locator('html')).toHaveAttribute('lang',next);
      await control('tab-data').click();
      await page.getByRole('button',{name:dictionaries[next].config.memoriesAction,exact:true}).click();
      await expect(page.locator('.memory-leaf')).toHaveCount(1);
      await page.locator('.memory-leaf .mem-pinicon').hover();
      await expect(page.getByRole('tooltip',{name:dictionaries[next].memory.pinTip})).toBeVisible();
      await expect(page.locator('.memory-leaf')).toContainText(note);
    } finally {
      await meeting.close(page);
    }
  });
}
