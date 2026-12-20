import { describe, expect, it, vi, afterEach } from "vitest";
import { PerformanceController } from "./performanceController";

afterEach(() => vi.useRealTimers());

describe("performance lifecycle", () => {
  function make() {
    vi.useFakeTimers();
    const seen: string[] = [];
    const controller = new PerformanceController(
      name => seen.push(name ?? "neutral"),
      async gesture => { seen.push(gesture); return true; },
      () => {},
    );
    controller.beginTurn("t");
    return {controller, seen};
  }
  it("applies a face before a prop and preserves its expiry across motion-only cues", async () => {
    const {controller, seen} = make();
    controller.apply({id:"a",offset:0,expression:{ name:"shy", intensity:1.2,duration:.5 },motion:"open-journal"}, "t");
    expect(controller.state).toEqual({name:"shy", intensity:1});
    await vi.advanceTimersByTimeAsync(200);
    controller.apply({id:"b",offset:1,motion:"show-letter"}, "t");
    await vi.advanceTimersByTimeAsync(310);
    expect(controller.state.name).toBeNull();
    expect(seen).toEqual(["shy","open-journal","show-letter","neutral"]);
  });
  it("replaces old timers and holds the last face until the earlier expiry", async () => {
    const {controller} = make();
    controller.apply({ id: "a", offset: 0, expression: { name: "happy", intensity: 1, duration: .5 } }, "t");
    await vi.advanceTimersByTimeAsync(200);
    controller.apply({ id: "b", offset: 1, expression: { name: "curious", intensity: .4, duration: 30 } }, "t");
    await vi.advanceTimersByTimeAsync(400);
    expect(controller.state.name).toBe("curious");
    controller.endTurn("t");
    await vi.advanceTimersByTimeAsync(1201);
    expect(controller.state.name).toBeNull();
  });
  it("keeps a resumed turn together and forgets a pending prop when another turn begins", async () => {
    vi.useFakeTimers();
    let resolve!: (ok: boolean) => void;
    const clear = vi.fn();
    const controller = new PerformanceController(
      () => {},
      () => new Promise<boolean>(accept => { resolve = accept; }),
      clear,
    );
    controller.beginTurn("first");
    clear.mockClear();
    controller.apply({id:"first", offset:0, motion:"show-letter", expression:{name:"happy",intensity:1}}, "first");
    controller.beginTurn("first");
    expect(clear).not.toHaveBeenCalled();
    expect(controller.state.name).toBe("happy");
    controller.endTurn("first");
    controller.beginTurn("next");
    expect(clear).toHaveBeenCalledOnce();
    expect(controller.state.name).toBeNull();
    controller.apply({id:"next", offset:0, expression:{name:"curious",intensity:.8}}, "next");
    resolve(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(controller.state.name).toBe("curious");
    expect(controller.trace.map(e => e.result)).toEqual(["applied", "applied"]);
  });
  it("rejects unrecognized names without dropping the valid companion cue", () => {
    const {controller, seen} = make();
    for (const name of ["unknown", "__proto__", "constructor"]) {
      expect(controller.apply({id:"x",offset:0,expression:{name,intensity:.3}}, "t")).toBe("expression-unavailable");
      expect(controller.apply({id:"x",offset:0,motion:name}, "t")).toBe("motion-unavailable");
    }
    controller.apply({id:"x",offset:0,motion:"unknown",expression:{name:"concern",intensity:.3}},"t");
    expect(seen).toEqual(["concern"]);
  });
  it("cancels obsolete gestures and ignores late work from finished and cancelled turns", async () => {
    const {controller, seen} = make();
    const cue = {id:"x",offset:0,motion:"hold-gamepad"};
    controller.endTurn("t");
    expect(controller.apply(cue, "t")).toBe("stale-turn");
    controller.beginTurn("t2");
    controller.apply(cue, "t2");
    controller.cancel();
    expect(controller.apply(cue,"t2")).toBe("stale-turn");
    await vi.runAllTimersAsync();
    expect(controller.trace.some(entry=>entry.result==="motion-applied")).toBe(false);
    expect(seen).toEqual(["hold-gamepad"]);
  });
});

describe('visible expression beats', () => {
  const smile = {id:'first',offset:0,expression:{name:'happy', intensity:1}};
  const ask = {id:'second',offset:6,expression:{name:'curious', intensity:1}};
  function stage() {
    vi.useFakeTimers();
    const faces: (string|null)[] = [];
    const controller = new PerformanceController(name => faces.push(name), async () => true, () => {});
    controller.beginTurn('turn');
    controller.beginSentence('turn', 240);
    controller.apply(smile,'turn');
    controller.apply(ask,'turn');
    return {controller,faces};
  }
  it('counts visible time from the first actual paint and never waits for the next subtitle tick', () => {
    const {controller,faces} = stage();
    vi.advanceTimersByTime(200);
    expect(faces).toEqual(['happy']);
    controller.painted('happy');
    vi.advanceTimersByTime(150);
    controller.painted('happy');
    vi.advanceTimersByTime(89);
    expect(faces).toEqual(['happy']);
    vi.advanceTimersByTime(1);
    expect(faces).toEqual(['happy','curious']);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('finishes a brief last line during the existing release time', () => {
    const {controller,faces} = stage();
    controller.painted('happy');
    controller.endTurn('turn');
    vi.advanceTimersByTime(500);
    expect(faces).toEqual(['happy','curious']);
    vi.advanceTimersByTime(700);
    expect(faces).toEqual(['happy','curious',null]);
  });
  it.each(['next sentence','replacement turn','cancel'])('discards the unpainted part on %s', action=>{
    const {controller,faces} = stage();
    if(action==='next sentence') controller.beginSentence('turn', 240);
    else if(action==='replacement turn') controller.beginTurn('other');
    else controller.cancel();
    controller.painted('happy');
    vi.runAllTimers();
    expect(faces).not.toContain('curious');
  });
  it('does not spend the second expression in a hidden scene', () => {
    const {controller, faces} = stage();
    controller.painted('happy');
    vi.advanceTimersByTime(80);
    controller.pauseBeats(true);
    vi.advanceTimersByTime(3000);
    expect(faces).toEqual(['happy']);
    controller.pauseBeats(false);
    vi.advanceTimersByTime(159);
    expect(faces).toEqual(['happy']);
    vi.advanceTimersByTime(1);
    expect(faces).toEqual(['happy','curious']);
  });
  it('lands on the final face when motion is reduced mid-line', () => {
    const {controller, faces} = stage();
    controller.painted('happy');
    controller.finishBeats();
    expect(faces).toEqual(['happy','curious']);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('falls back to the next drawing if the first one never decodes', () => {
    const {faces} = stage();
    vi.advanceTimersByTime(1001);
    expect(faces).toEqual(['happy','curious']);
  });
  it('advances on a failed drawing but ignores stale failures', () => {
    const {controller,faces} = stage();
    controller.unavailable("pout");
    expect(faces).toEqual(["happy"]);
    controller.unavailable("happy");
    expect(faces).toEqual(["happy","curious"]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('keeps a bounded tail and lets the final expression win a dense line', () => {
    const {controller,faces} = stage();
    for (let i=0;i<50;i++)controller.apply({...smile,id:String(i),offset:i+7},'turn');
    controller.apply({...ask,id:"last",offset:71,expression:{name:'pout',intensity:.5}},'turn');
    vi.runAllTimers();
    expect(faces.length).toBeLessThanOrEqual(4);
    expect(faces.at(-1)).toBe('pout');
  });
});
