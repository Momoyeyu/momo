// Exercise production NativeControl without ever launching an OS helper.
import { createInterface } from "node:readline";
import { writeFile } from "node:fs/promises";
import { NativeControl, nativeErrorCode } from "../../../plugin-host/src/core/native-control.mjs";

const bounds = {x:0, y:0, width:640, height:480};
const target = {windowId:1, ownerPid:12, bundleId:"test.app", name:"Test", path:"/Synthetic.app", bounds};
const proof = {ready:true, moves:0, activity:"local", context:"local", focus:"local"};
const seen = [];
let fixture;

const host = new NativeControl(() => {}, async input => {
  if (input.action === "permissions") return {inputPermission:true, screenPermission:true, applications:[]};
  if (input.action === "targets") return {observationProtocol:1, inputProtocol:1, targets:[target],
    inputPermission:true, screenPermission:true, horizontalScrollProtocol:1};
  if (input.action === "observe") {
    const frame = {view:input.view, geometry:"fixture", bounds, inputProof:proof};
    if (input.view === "status") return frame;
    if (fixture.fault === "capture") throw Error("CAPTURE_FAILED");
    await writeFile(input.output, Buffer.from(fixture.png, "base64"));
    return {...frame, signature:{w:640,h:480,tiles:["synthetic"]}, sourceWidth:640, sourceHeight:480};
  }
  if (!input.inputLease || input.inputProof !== proof) throw Error("STALE_OBSERVATION");
  if (fixture.fault === "stale") throw Error("STALE_OBSERVATION");
  seen.push(input.action);
  if (fixture.fault === "partial") throw Error("FOCUS_CHANGED");
  if (fixture.fault === "unknown") throw Error("private helper diagnostic");
  if (fixture.fault === "review") throw Error("REVIEW_SEND");
  return {executed:true};
});

async function dispatch({method, params}) {
  const permit = {expiresAt: Date.now() + 4000};
  switch (method) {
    case "native.targets": return host.targets(params);
    case "native.permissions": return host.permissionStatus();
    case "native.start": return host.start({...params, permit});
    case "native.observe": return host.observe(permit, params.bindingId, params.command);
    case "native.action": return host.action(params.command, permit, params.version, params.bindingId);
    case "native.stop": return host.stop();
    case "trace": return {seen, stopped: !host.binding};
    default: throw Error("Unexpected method");
  }
}
for await (const line of createInterface({input:process.stdin})) {
  fixture = JSON.parse(line);
  try { console.log(JSON.stringify({result:await dispatch(fixture)})); }
  catch (error) { console.log(JSON.stringify({error:nativeErrorCode(error)})); }
}
await host.stop();
