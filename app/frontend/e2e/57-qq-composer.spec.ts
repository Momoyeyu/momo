import {test,expect} from './fixtures';
import {bootChat,readState,writeState,useStateRestore} from './helpers';
import type {PhoneDraft,PhoneMessage} from '../src/services/phoneClient';
import {phoneEvents} from './phoneEvents';

test.afterEach(useStateRestore());

test('QQ stays closed until opened, and a receipt batch goes directly into the history',async({page,request},info)=>{
 // The previous browser context can exit before its on-page lease release completes.
 await expect.poll(async()=>(await (await request.get('/api/meeting')).json()).activation,
  {timeout:20_000}).toBe('dormant');
 const state=await readState(request);
 const settings=state.settings as {general:Record<string,unknown>};
 settings.general.phonePresentation='auto';
 await writeState(request,state);
 await page.emulateMedia({reducedMotion:'no-preference'});
 const first='你好 👩🏽‍💻，我想到了两件事。';
 const second='晚点再跟你说第二件。';
 let draft:PhoneDraft|null={runId:'run',segmentId:'out:run:0',text:first,phase:'typing'};
 let messages:PhoneMessage[]=[];
 let answered=false;
 let namesReady=false;
 const events=await phoneEvents(page,request);
 await page.route('**/api/phone?**',async route=>{
  const peer=new URL(route.request().url()).searchParams.get('peer');
  answered=true;
  await route.fulfill({json:{
   ...events.version,
   apps:[{id:'momo-qq',provider:'qq',name:'QQ',enabled:true,pending:1}],
   accountKey:'qq-test',selfNickname:'月桃',pending:1,conversations:[
    {id:'20002',name:namesReady?'小岚':'20002',kind:'private',pending:1,preview:'正在回复'},
    {id:'30003',name:'阿木',kind:'private',pending:0,preview:'另一条会话'},
   ],
   messages:peer==='20002'?messages:[],draft:peer==='20002'?draft:null,operations:[],
   hasMore:false,nextBefore:null,activity:null,lastActivity:{eventId:'activity-1',runId:'run',source:'qq',peerId:'20002'},
  }});
 });
 await bootChat(page);
 await expect.poll(()=>answered).toBe(true);
 const toggle=page.locator('.phone-toggle');
 await expect(toggle).toHaveAttribute('aria-expanded','false');
 await toggle.click();
 const phone=page.locator('.phone-surface');
 await phone.getByRole('button',{name:'QQ',exact:true}).click();
 await expect(phone.getByText('QQ 联系人',{exact:true})).toBeVisible();
 await expect(phone.getByText('20002',{exact:true})).toHaveCount(0);
 namesReady=true;
 await events.changed("conversation");
 await phone.getByText('小岚',{exact:true}).click();
 await expect(phone.locator('.phone-app-title')).toHaveText('小岚');
 const composer=phone.getByRole('textbox',{name:'momo 的输入框'});
 await expect(composer.locator('i')).toHaveCSS('animation-name','phone-caret');
 await page.emulateMedia({reducedMotion:'reduce'});
 await expect(composer).toHaveText(first);
 await expect(composer).toHaveAttribute('aria-readonly','true');
 await expect(composer.locator('i')).toHaveCSS('animation-name','none');
 expect(await composer.evaluate(el=>!!el.closest('.phone-scroll'))).toBe(false);
 await expect(phone.locator('.phone-message.out')).toHaveCount(0);
 await phone.screenshot({path:info.outputPath('qq-composer.png')});
 messages=[first,second].map((text,index)=>({id:'out:run:'+index,text,direction:'out',speaker:'momo',status:'delivered',at:'2026-12-03T00:00:0'+index+'Z'}));
 await events.changed("delivery");
 await expect(phone.locator('.phone-message.out p')).toHaveText([first,second]);
 await expect(phone.locator('.phone-message.out small span').first()).toHaveText('月桃');
 await expect(composer).toHaveText(''); // A snapshot may contain both the old draft and the accepted receipt.
 draft={runId:'next',segmentId:'out:next:0',text:'只属于这个联系人的草稿',phase:'typing'};
 await events.changed("typing");
 await expect(composer).toHaveText(draft.text);
 await phone.getByRole('button',{name:'返回',exact:true}).click();
 await phone.getByText('阿木',{exact:true}).click();
 await expect(composer).toHaveText('');
 await expect(phone.locator('.phone-message.out')).toHaveCount(0);
});
