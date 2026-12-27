import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {bindPetInputToggle} from "./desktopInput";

const mock = vi.hoisted(() => ({
  visit: {leaseId:"local", revision:1} as {leaseId:string;revision:number} | undefined,
}));
vi.mock("./desktopPresence", () => ({confirmedDesktopVisit: () => mock.visit}));
const listeners = new Map<string,(event?: unknown) => void>();
const focusEditor = vi.fn(), toggle = vi.fn(() => true);
let focused = true, modal = false, frame: (() => void) | undefined;
function press(changes: Record<string,unknown> = {}) {
  const preventDefault = vi.fn();
  listeners.get("keydown")?.({key:"d",metaKey:true,isTrusted:true,preventDefault,...changes});
  return preventDefault;
}
beforeEach(() => {
  listeners.clear();
  vi.clearAllMocks();
  frame = undefined;
  focused = true;
  modal = false;
  mock.visit = {leaseId:"local",revision:1};
  vi.stubGlobal("navigator",{platform:"MacIntel"});
  vi.stubGlobal("window",{
    momoDesktop:{}, addEventListener:(name:string, callback:()=>void)=>listeners.set(name,callback),
    removeEventListener:(name:string)=>listeners.delete(name),
  });
  vi.stubGlobal("document",{
    hidden:false, hasFocus:()=>focused,
    querySelectorAll:()=>modal?[{closest:()=>null,matches:()=>false,getClientRects:()=>[{}]}]:[],
  });
  vi.stubGlobal("requestAnimationFrame",(fn:()=>void)=>{frame=fn;return 1;});
  vi.stubGlobal("cancelAnimationFrame",()=>{frame=undefined;});
});
afterEach(()=>vi.unstubAllGlobals());

it("handles one focused, trusted press, then returns focus to the editor",()=>{
  const unbind=bindPetInputToggle(toggle,focusEditor);
  expect(press()).toHaveBeenCalledOnce();
  press({repeat:true});
  expect(toggle).toHaveBeenCalledOnce();
  frame?.();
  expect(focusEditor).toHaveBeenCalledOnce();
  unbind?.();
  press();
  expect(toggle).toHaveBeenCalledOnce();
});

it("keeps the shortcut available over a help bubble but not an open panel",()=>{
  const unbind=bindPetInputToggle(toggle,focusEditor);
  const bubble={closest:()=>null, getClientRects:()=>[{}], matches:(selector:string)=>selector.includes(".tooltip-bubble")};
  const dialog={...bubble,matches:()=>false};
  vi.stubGlobal("document",{hasFocus:()=>true,querySelectorAll:()=>[bubble]});
  expect(press()).toHaveBeenCalledOnce();
  vi.stubGlobal("document",{hasFocus:()=>true,querySelectorAll:()=>[bubble,dialog]});
  frame?.();
  expect(focusEditor).not.toHaveBeenCalled();
  expect(press()).not.toHaveBeenCalled();
  expect(toggle).toHaveBeenCalledOnce();
  unbind?.();
});

it("does not listen in the browser, another app, a modal, or an unapproved visit",()=>{
  vi.stubGlobal("navigator",{platform:"Linux"});
  bindPetInputToggle(toggle,focusEditor);
  expect(listeners.size).toBe(0);
  vi.stubGlobal("navigator",{platform:"MacIntel"});
  const unbind=bindPetInputToggle(toggle,focusEditor);
  for(const extra of [{shiftKey:true},{ctrlKey:true},{altKey:true},{defaultPrevented:true},
      {isTrusted:false},{isComposing:true},{key:"x"},{metaKey:false}]) {
    expect(press(extra)).not.toHaveBeenCalled();
  }
  modal=true; press();
  modal=false; focused=false; press();
  focused=true; mock.visit=undefined; press();
  expect(toggle).not.toHaveBeenCalled();
  unbind?.();
  vi.stubGlobal("window",{});
  expect(bindPetInputToggle(toggle,focusEditor)).toBeUndefined();
});

it.each(["replaced","blurred","revoked","editing","closed"])("drops a queued focus when %s",cause=>{
  const unbind=bindPetInputToggle(toggle,focusEditor);
  press();
  if(cause==="replaced") mock.visit={leaseId:"local",revision:2};
  if(cause==="blurred") listeners.get("blur")?.();
  if(cause==="revoked") mock.visit=undefined;
  if(cause==="editing") modal=true;
  if(cause==="closed") unbind?.();
  frame?.();
  expect(focusEditor).not.toHaveBeenCalled();
});
