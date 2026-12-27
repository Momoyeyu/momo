import {test, expect} from './fixtures';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import JSZip from 'jszip';
import {presentation} from './helpers/runtime';
import {bootChat,openTab, readState, writeState, settle} from './helpers';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function blobs(page: import('@playwright/test').Page) {
  return page.evaluate(async () => {
    const {allBlobs} = await import('/src/lib/idb.ts');
    const result: Record<string,string> = {};
    for (const [key,blob] of Object.entries(await allBlobs())) {
      const digest = await crypto.subtle.digest('SHA-256',await (blob as Blob).arrayBuffer());
      result[key]=Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
    }
    return result;
  });
}

test('backup restores K2, preferences and memory and preserves opaque files from older versions', async ({page,request}, info) => {
  test.setTimeout(120_000);
  await page.emulateMedia({reducedMotion:'reduce'});
  await bootChat(page);
  await expect.poll(() => page.evaluate(() => !!sessionStorage.getItem('momo.meeting-owner.v1'))).toBe(true);
  const model = Buffer.from("retired costume bytes; not executable or an image");
  const id = "av_saved";
  await openTab(page,'定制');
  await page.evaluate(async ({id,data})=>{
    const {replaceBlobs} = await import('/src/lib/idb.ts');
    await replaceBlobs({[id]:new Blob([new Uint8Array(data)]),[id+':thumb']:new Blob(['old thumbnail'])});
  }, {id,data:[...model]});
  await page.locator('[data-appearance=momo-k2]').click();
  await expect.poll(async ()=>(await readState(request)).avatarId).toBe("momo-k2");
  await expect.poll(async ()=>(await presentation(page))?.avatarId).toBe("momo-k2");
  await page.evaluate(async()=>{
    const entry=performance.getEntriesByType('resource').find(item=>new URL(item.name).pathname==='/src/lib/store.ts')!;
    const store=await import(entry.name);
    const state=store.getState();
    store.update({settings:{...state.settings,llm:{...state.settings.llm,key:'synthetic-backup-marker'}}});
  });
  const savedMemory = await (await request.post('/api/memories',{data:{content:'three-store preserved memory'}})).json();
  await page.keyboard.press('Escape');
  await openTab(page,'数据');
  const backupRow = page.locator('#config-data .opt-row').filter({has:page.getByText('备份',{exact:true})});
  await expect(backupRow.locator('.opt-ctl').getByRole('button')).toHaveCount(2);
  await expect(backupRow.getByRole('button',{name:'导出备份',exact:true})).toHaveAttribute('data-tip','导出');
  await expect(backupRow.getByRole('button',{name:'导入备份',exact:true})).toHaveAttribute('data-tip','导入');
  await expect(backupRow).not.toContainText('备份包含聊天');
  const backupHint = backupRow.getByRole('button',{name:'查看「备份」详情',exact:true});
  await expect(backupHint).toHaveAccessibleDescription(/备份包含聊天.*恢复会替换当前数据/);
  await backupHint.hover();
  await expect(page.locator('.tooltip-bubble')).toContainText('恢复会替换当前数据');
  const download = page.waitForEvent('download');
  await backupRow.getByRole('button',{name:'导出备份',exact:true}).click();
  const file = await download;
  const path = info.outputPath('synthetic-backup.zip'); await file.saveAs(path);
  const archive = await JSZip.loadAsync(await readFile(path));
  const manifest = JSON.parse(await archive.file('manifest.json')!.async('string'));
  expect(Object.keys(manifest.files).filter(name=>name.startsWith('avatars/'))).toEqual([`avatars/${id}.zip`]);
  expect(sha(await archive.file(`avatars/${id}.zip`)!.async('nodebuffer'))).toBe(sha(model));
  expect(await archive.file('momo.yaml')!.async('string')).toContain('synthetic-backup-marker');
  expect((await archive.file('momo.db')!.async('nodebuffer')).subarray(0,16).toString()).toBe('SQLite format 3\0');
  await page.evaluate(async () => (await import('/src/lib/idb.ts')).replaceBlobs({}));
  const changed = await readState(request) as any; changed.settings.llm.key='after-export'; changed.avatarId='momo-k1';
  await writeState(request,changed); await request.delete(`/api/memories/${savedMemory.id}`);
  const after = await (await request.post('/api/memories',{data:{content:'discard post-export mutation'}})).json();
  // Keep a genuine preference edit in flight while Restore is pressed.
  // The request still reaches the isolated backend; only network scheduling is delayed.
  await page.route('**/api/state',async route=>{
    if(route.request().method()==='PATCH') await new Promise(resolve=>setTimeout(resolve,500));
    await route.continue();
  });
  const pendingEdit=page.waitForRequest(req=>new URL(req.url()).pathname==='/api/state' && req.method()==='PATCH');
  await page.reload(); await openTab(page,'数据');
  await page.evaluate(async () => {
    const store = await import('/src/lib/store.ts');
    store.updateGeneral({showStatus: !store.getSettings().general.showStatus});
  });
  await pendingEdit;
  const picker = page.waitForEvent('filechooser');
  await backupRow.getByRole('button',{name:'导入备份',exact:true}).click();
  await (await picker).setFiles(path);
  const confirmation = page.getByRole('dialog', {name: '恢复备份', exact: true});
  await expect(confirmation).toHaveAccessibleDescription(/synthetic-backup\.zip/);
  const reloaded = page.waitForEvent('framenavigated', frame => frame === page.mainFrame());
  await confirmation.getByRole('button', {name: '恢复备份', exact: true}).click();
  await reloaded;
  await page.waitForLoadState('domcontentloaded');
  await expect.poll(async () => ((await readState(request)) as any).settings.llm.key).toBe('synthetic-backup-marker');
  await expect.poll(async () => (await blobs(page))[id]).toBe(sha(model));
  const restored = await (await request.get('/api/memories')).json();
  expect(restored.some((m:any)=>m.id===savedMemory.id && m.content==='three-store preserved memory')).toBe(true);
  expect(restored.some((m:any)=>m.id===after.id)).toBe(false);
  await expect(page.locator('.settings-page')).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('momo.meeting-owner.v1'))).toBeNull();
  await page.locator('[data-intro=settings-back]').click();
  await expect(page.locator('.title-screen')).toBeVisible();
  await expect(page.locator('.meeting-gate')).toHaveCount(0);
  await bootChat(page);
  await expect(page.locator('.chat-page')).toBeVisible();
  await settle(page);
  await expect.poll(async () => (await presentation(page))?.avatarId).toBe('momo-k2');
  const actor=page.locator('.portrait-canvas');
  await expect(actor).toHaveAttribute('data-avatar','momo-k2');
  await expect(actor).toHaveCSS("opacity","1");
  expect(await actor.evaluate((c:HTMLCanvasElement)=>c.getContext("2d")!
    .getImageData(0,0,c.width,c.height).data.some((v,i)=>i%4===3&&v>200))).toBe(true);
  expect((await readState(request)).avatars).toBeUndefined();
  // The deliberately delayed edit must not overwrite the newly restored state.
  await page.waitForTimeout(1500);
  expect(((await readState(request)) as any).settings.llm.key).toBe('synthetic-backup-marker');
  expect((await readState(request)).avatarId).toBe('momo-k2');
  await page.screenshot({path:info.outputPath('restored-portrait.png')});
});
