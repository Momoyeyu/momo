// TTS 合成语言：必须跟随「通用」页的**对话语言**（chatLang），
// 而不是界面语言、也不是 TTS 自己的字段。
//
// 走 backlog 的「回放」路径验证：它和实时回合共用同一处语言解析，
// 是对这个需求最干净的观测点。
// 拦下 /api/tts/speech（后端代理）读请求体，不依赖真实的 GPT-SoVITS。
import { expect, test } from "./fixtures";
import { gotoRoute, readState, useStateRestore, writeState } from "./helpers";

const restore = useStateRestore();

// 在隔离生活中创建可回放的真实展示记录；不回滚账本。
const PROMPT = "只回复两个字：收到";
test.afterEach(restore);

type Body = { input?: string; lang?: string; voice?: string };

test("TTS 请求的 lang = 对话语言（日语/英语/auto 三种）", async ({ page, request }) => {
  const bodies: Body[] = [];
  await page.route("**/api/tts/speech", async (route) => {
    bodies.push(JSON.parse(route.request().postData() ?? "{}") as Body);
    await route.fulfill({
      status: 200,
      headers: { "Content-Type": "audio/pcm", "X-Sample-Rate": "32000" },
      body: "",
    });
  });

  const initial = await readState(request);
  (initial.settings as {tts: {url:string; voice:string}}).tts = {url:'http://tts.test', voice:'ref.wav'};
  await writeState(request, initial);

  // 自己创建已实际展示的回合，不依赖其他 spec 的记录。
  await gotoRoute(page, "chat");
  await page.locator(".input-row input").fill(PROMPT);
  await page.getByLabel("发送").click();
  await expect(page.getByLabel("发送",{exact:true})).toBeVisible();

  // 回合跑完（按钮可点）再断言；期间句子逐条落库，故这里等到的是真实持久化结果
  await gotoRoute(page, "backlog");
  await expect(page.locator(".bl-replay:not([disabled])").first()).toBeVisible({
    timeout: 30_000,
  });

  // auto 的期望值 = 界面语言（useStateRestore 已把 lang 固定为 zh）
  const cases: [string, string][] = [
    ["ja", "ja"],
    ["en", "en"],
    ["auto", "zh"],
  ];

  for (const [chatLang, want] of cases) {
    const state = await readState(request);
    (state.settings as { general: { chatLang: string } }).general.chatLang = chatLang;
    // 参考音频随便给个文件名：请求被 page.route 拦下，不会真的到 backend
    const tts = (state.settings as { tts: { url: string; voice: string } }).tts;
    tts.url = tts.url || "http://tts.test";
    tts.voice = "ref.wav";
    await writeState(request, state);

    await page.reload(); // 重新 boot 才能让 store 读到新配置
    await expect(page.locator(".bl-replay:not([disabled])").first()).toBeVisible();

    bodies.length = 0;
    await page.locator(".bl-replay:not([disabled])").first().click();
    await expect
      .poll(() => bodies.length, { timeout: 20_000 })
      .toBeGreaterThan(0);

    expect(bodies.at(-1)?.lang, `chatLang=${chatLang} 时 TTS lang 应为 ${want}`).toBe(want);
    expect(bodies.at(-1)?.input).toBeTruthy();
  }
  const quiet = await readState(request);
  Object.assign((quiet.settings as {general: object}).general, {voiceMuted:false, voiceVolume:0});
  await writeState(request,quiet);
  await page.reload();
  const replay = page.locator(".bl-replay").first();
  await expect(replay).toBeDisabled();
  await expect(replay).toHaveAttribute("aria-description", "请先取消语音静音并调高音量。");
});

test("标题页设置保持语音休眠，主动试听才请求合成", async ({page,request}) => {
  const state = await readState(request);
  const { tts } = state.settings as {tts: {url:string; voice:string}};
  Object.assign(tts, {url:"http://tts.test", voice:"ref.wav"});
  await writeState(request, state);
  let requests = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/tts/speech", async route => {
    requests++;
    await gate;
    await route.fulfill({contentType:"audio/pcm",headers:{"X-Sample-Rate":"32000"},body:Buffer.alloc(6400)});
  });
  await gotoRoute(page,"settings");
  await page.locator("[data-intro=tab-models]").click();
  await page.getByRole('button',{name:'配置语音'}).click();
  const card = page.locator('[data-intro="tts"]');
  const prompt = card.locator("input").last();
  const automaticSpeech = page.waitForRequest("**/api/tts/speech", {timeout:900})
    .then(() => true, () => false);
  await prompt.fill("试听参考文本");
  await prompt.press("Tab");
  try {
    expect(await automaticSpeech).toBe(false);
    expect(requests).toBe(0);
    await card.getByRole("button",{name:"试听",exact:true}).click();
    await expect.poll(() => requests).toBe(1);
  } finally {release();}
  await expect(card.locator(".probe-btn")).toHaveAttribute("data-probe-state", "passed");
  expect(requests).toBe(1);
});

test("切换语音引擎后各自保留地址与密钥", async ({page, request}) => {
  const state = await readState(request);
  const {tts} = state.settings as {tts: object};
  Object.assign(tts, {engine:"gpt-sovits", url:"http://gpt.test", key:"gpt-key", prompt:"原有参考文本"});
  await writeState(request, state);
  await gotoRoute(page, "settings");
  await page.getByRole("button", {name:"配置语音"}).click();
  const card = page.locator('[data-intro="tts"]');
  const engine = card.getByRole("button", {name:/合成引擎/});
  const endpoint = card.locator("input").first();
  const key = card.locator('input[type="password"]');

  await engine.click();
  await card.getByRole("option", {name:"IndexTTS"}).click();
  await expect(endpoint).toHaveValue("");
  await expect(card.getByPlaceholder("音频里的话，可留空")).toHaveCount(0);
  await endpoint.fill("http://index.test");
  await key.fill("index-key");
  await engine.click();
  await card.getByRole("option", {name:"GPT-SoVITS"}).click();
  await expect(endpoint).toHaveValue("http://gpt.test");
  await expect(key).toHaveValue("gpt-key");
  await engine.click();
  await card.getByRole("option", {name:"IndexTTS"}).click();
  await expect(endpoint).toHaveValue("http://index.test");
  await expect(key).toHaveValue("index-key");
  await expect.poll(async () => (await readState(request)).settings).toMatchObject({
    tts: {engine:"index-tts", indexUrl:"http://index.test", indexKey:"index-key", url:"http://gpt.test", key:"gpt-key"},
  });
  await endpoint.fill("http://index.test:80/next");
  await expect(key).toHaveValue("index-key");
  await endpoint.fill("https://second.test/next");
  await expect(key).toHaveValue("");
  await expect.poll(async () => (await readState(request)).settings).toMatchObject({
    tts:{engine:"index-tts",indexUrl:"https://second.test/next",indexKey:"",url:"http://gpt.test",key:"gpt-key"},
  });
  await engine.click();
  await card.getByRole("option", {name:"GPT-SoVITS"}).click();
  await endpoint.fill("http://gpt.test:7777");
  await expect(key).toHaveValue("");
});

test("v1 keeps the selected voice and script across preview, chat and replay", async ({page,request}) => {
  const {createServer} = await import("node:http");
  const audio = Buffer.alloc(4800);
  for (let i = 0; i < audio.length / 2; i++) audio.writeInt16LE(Math.round(1600 * Math.sin(i * .07)), 2 * i);
  const calls: {engine:string; operation:string; data:Record<string,any>; authorized:boolean}[] = [];
  let failReference = true;
  const server = createServer(async (req, res) => {
    const [,engine,version,operation] = req.url!.split("/");
    const parts = [];
    for await (const part of req) parts.push(part);
    const data = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {};
    calls.push({engine, operation, data, authorized:req.headers.authorization === "Bearer " + engine + "-fixture"});
    const json = (status:number, value:unknown) => {
      res.writeHead(status,{"content-type":"application/json"});
      res.end(JSON.stringify(value));
    };
    if (version !== "v1") return json(404,{});
    if (operation === "capabilities") return json(200,{protocol:"momo-tts/v1",engine,ready:true,resident:true});
    if (operation === "sessions") return json(200,{});
    if (operation === "references") {
      if (failReference) return json(422,{error:{code:"reference_duration",message:"Provider details are private"}});
      return json(200,{reference_id:"fixture-" + engine});
    }
    if (operation === "speech") {
      res.writeHead(200,{"Content-Type":"audio/pcm","X-Momo-Protocol":"momo-tts/v1","X-Sample-Rate":"24000"});
      res.write(audio.subarray(0,37));
      res.end(audio.subarray(37));
      return;
    }
    json(404,{});
  });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No test listener");
    const base = "http://127.0.0.1:" + address.port;
    const fixture = Buffer.from("synthetic reference for loopback only");
    const uploaded = await request.post("/api/tts/ref",{multipart:{
      file:{name:"synthetic.flac",mimeType:"audio/flac",buffer:fixture},
    }});
    expect(uploaded.ok()).toBe(true);
    const configure = async (engine:string) => {
      const state = await readState(request);
      const settings = state.settings as {tts:object;general:object};
      Object.assign(settings.tts,{engine,url:base+"/gpt",indexUrl:base+"/index",
        key:"gpt-fixture",indexKey:"index-fixture",voice:"synthetic.flac"});
      Object.assign(settings.general,{lang:"zh",chatLang:"zh",voiceMuted:false,voiceVolume:50});
      await writeState(request,state);
    };
    await configure("gpt-sovits");
    await gotoRoute(page,"settings");
    await page.locator("[data-intro=tab-models]").click();
    await page.getByRole("button",{name:"配置语音"}).click();
    const preview = page.locator('[data-intro="tts"] .probe-btn');
    await preview.click();
    await expect(preview).toHaveAttribute("data-tip","请使用 3 至 10 秒的清晰单人录音");
    expect(calls.some(call=>call.operation==="speech")).toBe(false);
    failReference = false;
    await preview.click();
    await expect(preview).toHaveAttribute("data-probe-state","passed");
    const spoken = () => calls.filter(call=>call.operation==="speech");
    expect(spoken()[0].data).toMatchObject({
      text:"Hi，我是 momo", reference_id:"fixture-gpt",language:"zh",
      intent:{scene:"preview"},pronunciations:{momo:"默默"},
    });
    await page.keyboard.press("Escape");
    await gotoRoute(page,"chat");
    await page.locator(".input-row input").fill(PROMPT);
    await page.getByLabel("发送").click();
    await expect.poll(()=>spoken().some(({data})=>["day","morning","evening","night"].includes(data.intent?.scene)))
      .toBe(true);
    await expect(page.getByLabel("发送",{exact:true})).toBeVisible();
    await gotoRoute(page,"backlog");
    await expect(page.locator(".bl-replay:not([disabled])").first()).toBeVisible();
    await configure("index-tts");
    await page.reload();
    await page.locator(".bl-replay:not([disabled])").first().click();
    await expect.poll(()=>spoken().at(-1)?.data.intent.scene).toBe("replay");
    expect(spoken().at(-1)?.data.reference_id).toBe("fixture-index");
    const refs = calls.filter(call=>call.operation==="references");
    expect(refs.map(ref=>ref.engine)).toEqual(["gpt","gpt","index"]);
    expect(refs.every(ref=>ref.data.language==="auto" && ref.data.audio_base64===fixture.toString("base64"))).toBe(true);
    expect(calls.every(call=>call.authorized)).toBe(true);
    expect(spoken().every(call=>!("audio_base64" in call.data))).toBe(true);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
});
