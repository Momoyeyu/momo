import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { webRequest, type Address } from "../../../contracts/commands";
const mock = vi.hoisted(() => ({
  post: vi.fn(async (_target: Address, _init: RequestInit) => new Response()),
  owner: { clientId: "owner", leaseId: "visit" } as { clientId: string; leaseId: string } | undefined,
  focus: false,
}));
vi.mock("./http", async (original) => ({
  ...(await original<typeof import("./http")>()),
  apiFetch: mock.post,
}));
vi.mock("./meetingClient", () => ({
  meetingIdentity: () => mock.owner,
  meetingSnapshot: () => ({ attention: { focus: mock.focus } }),
}));

beforeEach(() => {
  vi.resetModules();
  mock.post.mockClear();
  mock.owner = { clientId: "owner", leaseId: "visit" };
  mock.focus = false;
  const map = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => map.get(k),
    setItem: (k: string, v: string) => map.set(k, v),
  });
});
afterEach(() => vi.unstubAllGlobals());
const sent = () => vi.mocked(mock.post).mock.calls.map((call) => JSON.parse(call[1].body as string));

it.each(["vision","system"])("an unavailable %s disables live following without dropping speed controls", async issue => {
  const p = await import("./desktopPresence");
  p.desktopObservationAvailable(true);
  await p.syncDesktopPresence();
  mock.post.mockImplementationOnce(async (_,request) => new Response(JSON.stringify({
    ...JSON.parse(request.body as string),liveWindowIssue:issue,
  })));
  p.allowObservationForCurrentPet(true);
  await p.syncDesktopPresence();
  const before = sent().length;
  expect(p.currentFollowIssue()).toBe(issue);
  await expect(p.setWindowPreferences({ liveWindow:true, actionSpeed:"fast" })).rejects.toThrow();
  expect(sent()).toHaveLength(before);
  mock.post.mockImplementationOnce(async (_,request)=>new Response(request.body));
  await p.setWindowPreferences({ liveWindow:false, actionSpeed:"fast" });
  expect(p.currentWindowPreferences().actionSpeed).toBe("fast");
  await p.nativeWindowModeChanged("chat");
  expect(p.currentFollowIssue()).toBeUndefined();
});

async function petSession() {
  const p = await import("./desktopPresence");
  p.desktopObservationAvailable(true);
  await p.syncDesktopPresence();
  p.allowObservationForCurrentPet(true);
  await p.syncDesktopPresence();
  return p;
}

it.each(["focus-denied", "malformed", "transport", "focus-changed", "old-command"])(
  "a delayed %s grant never re-arms on a heartbeat", async reason => {
    const p = await import("./desktopPresence");
    p.desktopObservationAvailable(true);
    await p.syncDesktopPresence();
    let resolve!: (value:Response) => void, reject!: (error:Error) => void;
    mock.post.mockImplementationOnce(() => new Promise((ok, fail) => {resolve=ok; reject=fail;}));
    p.allowObservationForCurrentPet(true);
    const grant = p.syncDesktopPresence();
    const payload = sent().at(-1);
    expect(payload.observation).toBe(true);
    if (reason === "focus-denied") payload.observation = false;
    if (reason === "malformed") payload.observation = "false";
    if (reason === "focus-changed") mock.focus = true;
    if (reason === "old-command") payload.revision++;
    if (reason === "transport") reject(new Error("uncertain"));
    else resolve(new Response(JSON.stringify(payload)));
    await expect(grant).rejects.toThrow();
    expect(p.currentDesktopVisit()).toBeUndefined();
    expect(p.desktopCompanionOnly()).toBe(true);
    mock.focus = false;
    await p.syncDesktopPresence();
    await p.syncDesktopPresence();
    expect(sent().map(command=>command.observation)).toEqual([false,true,false]);
    await expect(p.setWindowPreferences({liveWindow:true,actionSpeed:"fast"})).rejects.toThrow();
    p.allowObservationForCurrentPet(true);
    await p.syncDesktopPresence();
    expect(p.currentDesktopVisit()!.revision).toBeGreaterThan(payload.revision);
  },
);

it("a stale refusal cannot close an explicit replacement visit", async () => {
  const p = await import("./desktopPresence");
  p.desktopObservationAvailable(true);
  await p.syncDesktopPresence();
  let finish!: (response:Response) => void;
  mock.post.mockImplementationOnce(() => new Promise(resolve => {finish=resolve;}));
  p.allowObservationForCurrentPet(true);
  const old = p.syncDesktopPresence();
  const refused = {...sent().at(-1),observation:false};
  mock.focus = true;
  await p.syncDesktopPresence();
  mock.focus = false;
  p.allowObservationForCurrentPet(true);
  await p.syncDesktopPresence();
  const current = p.currentDesktopVisit();
  finish(new Response(JSON.stringify(refused)));
  await old;
  expect(p.currentDesktopVisit()).toBe(current);
  expect(sent().at(-1).observation).toBe(true);
});

it("scopes window following and gesture speed to the confirmed visit only", async () => {
  const p = await petSession();
  const defaults = { liveWindow: false, actionSpeed: "balanced" };
  expect(p.currentWindowPreferences()).toEqual(defaults);
  expect(sent().at(-1)).not.toHaveProperty("liveWindow");
  for (const liveWindow of [true, false]) {
    for (const actionSpeed of ["deliberate", "fast", "balanced"] as const) {
      mock.post.mockImplementationOnce(async (_, request) => new Response(request.body));
      const previous = p.currentDesktopVisit()!;
      await p.setWindowPreferences({ liveWindow, actionSpeed });
      expect(p.currentWindowPreferences()).toEqual({ liveWindow, actionSpeed });
      expect(p.currentDesktopVisit()).toBe(previous);
      expect(sent().at(-1).visitRevision).toBe(previous.revision);
      expect(sent().at(-1).revision).toBeGreaterThan(previous.revision);
    }
  }
  mock.post.mockImplementationOnce(async (_, request) => new Response(request.body));
  await p.setWindowPreferences({ liveWindow: true, actionSpeed: "fast" });
  await p.nativeWindowModeChanged("chat");
  expect(p.currentWindowPreferences()).toEqual(defaults);
  expect(sent().at(-1)).not.toHaveProperty("actionSpeed");
  await p.nativeWindowModeChanged("pet");
  await expect(p.setWindowPreferences({ liveWindow: true, actionSpeed: "fast" })).rejects.toThrow();
  expect(sent().at(-1)).toMatchObject({ observation: false, mode: "pet" });
});

it("doesn't arm live reads after a handoff while consent is in flight", async () => {
  const p = await petSession();
  const armed = p.currentDesktopVisit()!;
  let finish!: (r: Response) => void;
  mock.post.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  const pending = p.setWindowPreferences({ liveWindow: true, actionSpeed: "fast" });
  const request = sent().at(-1);
  expect(p.currentWindowPreferences().liveWindow).toBe(false);
  expect(p.claimDesktopHandoff(armed)).toBe(true);
  finish(new Response(JSON.stringify(request)));
  await pending;
  expect(p.currentDesktopVisit()).toBeUndefined();
  expect(p.currentWindowPreferences()).toEqual({ liveWindow: false, actionSpeed: "balanced" });
  expect(sent().at(-1)).toMatchObject({ observation: false });
});

it.each(["unknown", "missing", "wrong-revision", "wrong-visit", "rejected"])(
  "withdraws a live choice after a %s acknowledgement", async failure => {
    const p = await petSession();
    mock.post.mockImplementationOnce(async (_, request) => {
      if (failure === "rejected") throw Error("request failed");
      if (failure === "missing") return new Response();
      const args = JSON.parse(request.body as string);
      if (failure === "wrong-revision") args.revision--;
      else if (failure === "wrong-visit") args.visitRevision--;
      else delete args.liveWindow;
      return new Response(JSON.stringify(args));
    });
    await expect(p.setWindowPreferences({ liveWindow: true, actionSpeed: "fast" })).rejects.toThrow();
    expect(p.currentDesktopVisit()).toBeUndefined();
    expect(p.currentWindowPreferences().liveWindow).toBe(false);
    expect(sent().at(-1)).toMatchObject({ observation: false });
  },
);

it.each(["success", "failure"])("a late preference %s cannot affect a replacement in the same meeting", async result => {
  const p = await petSession();
  const first = p.currentDesktopVisit()!;
  let finish!: (r: Response) => void;
  mock.post.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  const pending = p.setWindowPreferences({liveWindow:true, actionSpeed:"deliberate"});
  const old = sent().at(-1);
  expect(p.claimDesktopHandoff(first)).toBe(true);
  p.allowObservationForCurrentPet(true);
  await p.syncDesktopPresence();
  const fresh = p.currentDesktopVisit()!;
  finish(result === "success" ? new Response(JSON.stringify(old)) : new Response());
  await pending.catch(() => {});
  expect(p.currentDesktopVisit()).toBe(fresh);
  expect(p.currentWindowPreferences()).toEqual({liveWindow:false,actionSpeed:"balanced"});
  expect(p.claimDesktopHandoff(first)).toBe(false);
});

it("does not submit a preference before its underlying visit has been granted", async () => {
  const p = await import("./desktopPresence");
  p.desktopObservationAvailable(true);
  await p.syncDesktopPresence();
  let grant!: (r: Response) => void;
  mock.post.mockImplementationOnce(() => new Promise<Response>(resolve => { grant = resolve; }));
  p.allowObservationForCurrentPet(true);
  const entry = p.syncDesktopPresence();
  const original = p.currentDesktopVisit()!;
  const pref = p.setWindowPreferences({liveWindow:true, actionSpeed:"fast"});
  expect(sent().at(-1)).not.toHaveProperty("liveWindow");
  expect(p.claimDesktopHandoff(original)).toBe(true);
  grant(new Response());
  await entry;
  await expect(pref).rejects.toThrow();
  expect(sent().filter(x => "visitRevision" in x)).toEqual([]);
  expect(p.currentDesktopVisit()).toBeUndefined();
});

it.each(["send", "receipt"])("double Escape survives a preference %s between the two presses", async timing => {
  const listeners = new Map<string,(e:Partial<KeyboardEvent>)=>void>();
  const bridge = {handBack:vi.fn(async()=>{})};
  vi.stubGlobal("window", {
    momoDesktop:bridge,
    addEventListener:(name:string,fn:(e:Partial<KeyboardEvent>)=>void)=>listeners.set(name,fn),
    removeEventListener:(name:string)=>listeners.delete(name),
  });
  const p = await petSession();
  const original = p.currentDesktopVisit()!;
  const {bindDesktopHandoff} = await import("./desktopHandoff");
  const stop = vi.fn(), cleanup = bindDesktopHandoff(stop);
  const press = (timeStamp:number) => {
    for (const type of ["keydown","keyup"])
      listeners.get(type)?.({type,timeStamp,key:"Escape",isTrusted:true,getModifierState:()=>false});
  };
  let finish!: (r:Response)=>void;
  mock.post.mockImplementationOnce(()=>new Promise<Response>(resolve=>{finish=resolve;}));
  if (timing === "send") press(10);
  const change = p.setWindowPreferences({liveWindow:true, actionSpeed:"fast"});
  const args = sent().at(-1);
  if (timing === "receipt") press(10);
  finish(new Response(JSON.stringify(args)));
  await change;
  press(999);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(bridge.handBack).toHaveBeenCalledExactlyOnceWith(original);
  expect(p.currentDesktopVisit()).toBeUndefined();
  cleanup?.();
});

it("forgets the live choice on focus, owner change and page exit", async () => {
  const p = await petSession();
  for (const cause of ["focus", "owner", "exit"]) {
    mock.post.mockImplementationOnce(async (_, request) => new Response(request.body));
    await p.setWindowPreferences({ liveWindow: true, actionSpeed: "fast" });
    if (cause === "focus") mock.focus = true;
    if (cause === "owner") mock.owner = {clientId: "next", leaseId: "fresh"};
    if (cause === "exit") await p.releaseDesktopPresence();
    else await p.syncDesktopPresence();
    expect(p.currentWindowPreferences()).toEqual({ liveWindow: false, actionSpeed: "balanced" });
    mock.focus = false;
    p.allowObservationForCurrentPet(true);
    await p.syncDesktopPresence();
    expect(sent().at(-1)).not.toHaveProperty("liveWindow");
  }
});

it("a different client cannot inherit the prior choice through a matching lease string", async () => {
  const p = await petSession();
  const original = p.currentDesktopVisit()!;
  mock.owner = {clientId:"new-client",leaseId:original.leaseId};
  expect(p.currentDesktopVisit()).toBeUndefined();
  expect(p.claimDesktopHandoff(original)).toBe(false);
  await p.syncDesktopPresence();
  expect(p.currentDesktopVisit()).toBeUndefined();
  expect(sent().at(-1)).toMatchObject({clientId:"new-client", observation:false});
  await expect(p.setWindowPreferences({liveWindow:true, actionSpeed:"fast"})).rejects.toThrow();
});

it("never lets a stale handoff stop another visit, even after delayed acknowledgements", async () => {
  const p = await import("./desktopPresence");
  p.desktopObservationAvailable(true);
  await p.syncDesktopPresence();
  expect(p.currentDesktopVisit()).toBeUndefined();
  const notify = vi.fn();
  const unsubscribe = p.subscribeDesktopVisit(notify);
  let finish!: (r: Response) => void;
  mock.post.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  p.allowObservationForCurrentPet(true);
  const pending = p.syncDesktopPresence();
  const signal = { leaseId: "visit", revision: sent().at(-1).revision };
  expect(p.currentDesktopVisit()).toEqual(signal);
  expect(p.claimDesktopHandoff({ ...signal, leaseId: "stale" })).toBe(false);
  expect(p.claimDesktopHandoff({ ...signal, revision: signal.revision - 1 })).toBe(false);
  expect(p.claimDesktopHandoff(signal)).toBe(true);
  expect(p.claimDesktopHandoff(signal)).toBe(false);
  expect(p.currentDesktopVisit()).toBeUndefined();
  expect(sent().at(-1)).toMatchObject({ mode: "pet", observation: false });
  p.allowObservationForCurrentPet(true);
  await p.syncDesktopPresence();
  finish(new Response());
  await pending;
  expect(p.claimDesktopHandoff(signal)).toBe(false);
  expect(p.currentDesktopVisit()?.revision).toBeGreaterThan(signal.revision);
  mock.owner = undefined;
  await p.syncDesktopPresence();
  expect(p.currentDesktopVisit()).toBeUndefined();
  expect(notify).toHaveBeenCalledTimes(4);
  unsubscribe();
});

it("accepts only trusted, unmodified, separate presses within a single active visit", async () => {
  const listeners = new Map<string, (event: Partial<KeyboardEvent>) => void>();
  const bridge = { handBack: vi.fn(async () => {}), onDesktopHandoff: vi.fn() };
  vi.stubGlobal("window", {
    momoDesktop: bridge,
    addEventListener: (name: string, fn: (event: Partial<KeyboardEvent>) => void) => listeners.set(name, fn),
    removeEventListener: (name: string) => listeners.delete(name),
  });
  const p = await import("./desktopPresence");
  const { bindDesktopHandoff } = await import("./desktopHandoff");
  const stop = vi.fn(), cleanup = bindDesktopHandoff(stop);
  const native = bridge.onDesktopHandoff.mock.calls[0]![0];
  p.desktopObservationAvailable(true);
  await p.syncDesktopPresence();
  expect(listeners.size).toBe(0);
  const start = async () => {
    p.allowObservationForCurrentPet(true);
    await p.syncDesktopPresence();
    return p.currentDesktopVisit()!;
  };
  const key = (timeStamp: number, patch: Partial<KeyboardEvent> = {}, type = "keydown") =>
    listeners.get(type)?.({ type, timeStamp, isTrusted: true, key: "Escape",
      getModifierState: () => false, ...patch });
  const up = () => key(0, {}, "keyup");
  const first = await start();
  key(0); key(10, {repeat:true}); key(20); up();
  key(30, {isTrusted:false}); key(40, {shiftKey:true}); up();
  key(50); up(); key(60, {isComposing:true}); up();
  key(70); up(); listeners.get("blur")?.({});
  key(80); up(); key(1081); up();
  expect(stop).not.toHaveBeenCalled();
  key(2081);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(bridge.handBack).toHaveBeenCalledExactlyOnceWith(first);
  expect(listeners.size).toBe(0);
  native(first);
  const next = await start();
  native(first);
  expect(stop).toHaveBeenCalledTimes(1);
  native(next);
  expect(stop).toHaveBeenCalledTimes(2);
  expect(bridge.handBack).toHaveBeenCalledTimes(1);
  await start();
  cleanup?.();
  expect(listeners.size).toBe(0);
});

it("never captures or starts a turn and scopes explicit reading to this lease and pet visit", async () => {
  const p = await import("./desktopPresence");
  p.nativeWindowModeChanged("pet");
  expect(mock.post).not.toHaveBeenCalled();
  p.desktopObservationAvailable(true);
  await p.syncDesktopPresence();
  expect(sent().at(-1)).toMatchObject({ leaseId: "visit", mode: "pet", observation: false });
  p.allowObservationForCurrentPet(true);
  await p.syncDesktopPresence();
  await p.syncDesktopPresence();
  expect(sent()).toHaveLength(2);
  expect(sent().at(-1)).toMatchObject({ mode: "pet", observation: true });
  mock.focus = true;
  await p.syncDesktopPresence();
  mock.focus = false;
  await p.syncDesktopPresence();
  expect(sent().at(-1)).toMatchObject({ mode: "pet", observation: false });
  p.allowObservationForCurrentPet(true);
  await p.syncDesktopPresence();
  mock.owner = undefined;
  await p.syncDesktopPresence();
  expect(sent().at(-1)).toMatchObject({ leaseId: "visit", mode: "pet", observation: false });
  mock.owner = { clientId: "owner", leaseId: "new-visit" };
  await p.syncDesktopPresence();
  expect(sent().at(-1)).toMatchObject({ leaseId: "new-visit", mode: "pet", observation: false });
  for (const [target, init] of mock.post.mock.calls) {
    expect(webRequest(target)).toEqual({ method: "POST", path: "/api/computer/desktop/presence" });
    expect(init.keepalive).toBe(true);
  }
});

it("orders reload after its pagehide revocation even if the wall clock moves backwards", async () => {
  vi.spyOn(Date, "now").mockReturnValue(2000);
  try {
    const p = await import("./desktopPresence");
    p.desktopObservationAvailable(true);
    p.nativeWindowModeChanged("pet");
    p.allowObservationForCurrentPet(true);
    await p.syncDesktopPresence();
    await p.releaseDesktopPresence();
    const revoked = sent().at(-1).revision;
    vi.resetModules();
    vi.mocked(Date.now).mockReturnValue(1000);
    const fresh = await import("./desktopPresence");
    fresh.desktopObservationAvailable(true);
    await fresh.syncDesktopPresence();
    expect(sent().at(-1)).toMatchObject({ mode: "pet", observation: false });
    await fresh.nativeWindowModeChanged("chat");
    expect(sent().at(-1)).toMatchObject({ mode: "chat", observation: false });
    expect(sent().at(-1).revision).toBeGreaterThan(revoked);
  } finally {
    vi.restoreAllMocks();
  }
});

it.each(["focus", "disconnect", "replacement"])(
  "a pending native window switch cannot authorize after %s", async reason => {
    const p = await import("./desktopPresence");
    await p.nativeWindowModeChanged("chat");
    p.desktopObservationAvailable(true);
    await p.syncDesktopPresence();
    let complete!: () => void;
    const switchMode = vi.fn(() => new Promise(resolve => {
      complete = () => resolve({mode:"pet", clickThrough:false});
    }));
    vi.stubGlobal("window", {momoDesktop:{setWindowMode:switchMode}});
    const {setDesktopMode} = await import("./desktopWindow");
    const starting = setDesktopMode("pet", true);
    await vi.waitFor(() => expect(switchMode).toHaveBeenCalledOnce());
    const owner = mock.owner!;
    if (reason === "focus") mock.focus = true;
    else mock.owner = reason === "disconnect" ? undefined : {...owner, clientId:"replacement"};
    await p.syncDesktopPresence();
    mock.focus = false;
    mock.owner = owner;
    await p.syncDesktopPresence();
    complete();
    await starting;
    expect(p.currentDesktopVisit()).toBeUndefined();
    expect(sent().some(message => message.observation)).toBe(false);
  },
);

it("closes access before switching either way and restores normal chat only after the shell confirms it", async () => {
  const p = await import("./desktopPresence");
  await p.nativeWindowModeChanged("chat");
  p.desktopObservationAvailable(true);
  await p.syncDesktopPresence();
  let finishRequest!: () => void;
  mock.post.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishRequest = () => resolve(new Response());
      }),
  );
  let finishSwitch!: () => void;
  const bridge = {
    setWindowMode: vi.fn(
      (mode: "chat" | "pet") =>
        new Promise((resolve) => {
          finishSwitch = () => resolve({ mode, clickThrough: false });
        }),
    ),
    getWindowState: vi.fn(async () => {
      throw Error("Renderer lost");
    }),
  };
  vi.stubGlobal("window", { momoDesktop: bridge });
  const { setDesktopMode } = await import("./desktopWindow");
  const entry = setDesktopMode("pet", true);
  await vi.waitFor(() => expect(sent().at(-1)).toMatchObject({ mode: "pet", observation: false }));
  expect(bridge.setWindowMode).not.toHaveBeenCalled();
  finishRequest();
  await vi.waitFor(() => expect(bridge.setWindowMode).toHaveBeenCalledWith("pet"));
  expect(sent().at(-1)).toMatchObject({ mode: "pet", observation: false });
  finishSwitch();
  await entry;
  expect(sent().at(-1)).toMatchObject({ mode: "pet", observation: true });
  const exit = setDesktopMode("chat");
  await vi.waitFor(() => expect(bridge.setWindowMode).toHaveBeenCalledWith("chat"));
  expect(sent().at(-1)).toMatchObject({ mode: "pet", observation: false });
  finishSwitch();
  await exit;
  expect(sent().at(-1)).toMatchObject({ mode: "chat", observation: false });
  bridge.setWindowMode.mockRejectedValueOnce(Error("Window lost"));
  await expect(setDesktopMode("pet", true)).rejects.toThrow("Window lost");
  expect(sent().at(-1)).toMatchObject({ mode: "pet", observation: false });
});

it("returns from ordinary chat without posting after the meeting has ended", async () => {
  const p = await import("./desktopPresence");
  await p.nativeWindowModeChanged("chat");
  p.desktopObservationAvailable(true);
  await p.syncDesktopPresence();
  expect(sent()).toHaveLength(1);
  expect(sent()[0]).toMatchObject({ mode: "chat", observation: false });
  mock.owner = undefined;
  await p.syncDesktopPresence();
  await p.releaseDesktopPresence();
  expect(sent()).toHaveLength(1);

  mock.owner = { clientId: "owner", leaseId: "another" };
  await p.syncDesktopPresence();
  expect(sent().at(-1)).toMatchObject({ leaseId: "another", mode: "chat", observation: false });
});

it("does not repeat an acknowledged revocation when leaving the meeting", async () => {
  const p = await import("./desktopPresence");
  p.desktopObservationAvailable(true);
  p.allowObservationForCurrentPet(true);
  await p.syncDesktopPresence();
  await p.nativeWindowModeChanged("chat");
  const count = sent().length;
  expect(sent().at(-1)).toMatchObject({ mode: "chat", observation: false });
  mock.owner = undefined;
  await p.syncDesktopPresence();
  expect(sent()).toHaveLength(count);
});

it("revokes a possible visit when an older denial arrives late or the newest denial loses its reply", async () => {
  const p = await import("./desktopPresence");
  p.desktopObservationAvailable(true);
  await p.syncDesktopPresence();
  p.allowObservationForCurrentPet(true);
  await p.syncDesktopPresence();
  p.allowObservationForCurrentPet(false);
  let finished!: (r: Response) => void;
  mock.post.mockImplementationOnce(() => new Promise<Response>(resolve => { finished = resolve; }));
  const denial = p.syncDesktopPresence();
  p.allowObservationForCurrentPet(true);
  await p.syncDesktopPresence();
  finished(new Response());
  await denial;
  p.allowObservationForCurrentPet(false);
  mock.post.mockRejectedValueOnce(new Error("delivery uncertain"));
  await expect(p.syncDesktopPresence()).rejects.toThrow("delivery uncertain");
  const count = sent().length;
  mock.owner = undefined;
  await p.syncDesktopPresence();
  await p.releaseDesktopPresence();
  expect(sent()).toHaveLength(count + 1);
  expect(sent().at(-1)).toMatchObject({ leaseId: "visit", mode: "pet", observation: false });
});

it("a lost grant response still requires one explicit pagehide revocation", async () => {
  const p = await import("./desktopPresence");
  p.desktopObservationAvailable(true);
  await p.syncDesktopPresence();
  p.allowObservationForCurrentPet(true);
  mock.post.mockRejectedValueOnce(new Error("application suspended"));
  await expect(p.syncDesktopPresence()).rejects.toThrow("application suspended");
  await p.releaseDesktopPresence();
  await p.releaseDesktopPresence();
  expect(sent().map(value => value.observation)).toEqual([false, true, false]);
});

it("keeps a pagehide revocation when resuming a visit whose status was not confirmed", async () => {
  const p = await import("./desktopPresence");
  await p.nativeWindowModeChanged("chat");
  mock.post.mockRejectedValueOnce(new Error("unacknowledged resumption"));
  p.desktopObservationAvailable(true);
  await expect(p.syncDesktopPresence()).rejects.toThrow("unacknowledged resumption");
  await p.releaseDesktopPresence();
  expect(sent().map(value => value.observation)).toEqual([false, false]);
  expect(sent()[1].revision).toBeGreaterThan(sent()[0].revision);
});
