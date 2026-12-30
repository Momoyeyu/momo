import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, rmSync, symlinkSync, unlinkSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {SqliteSessionStore, durableValue} from "../src/storage.ts";
import {SqliteSessionManager} from "../src/session-manager.ts";
import {ActiveCompaction} from "../src/compaction.ts";

const scope = {runId:"first",audience:"owner",generation:5,configId:"fake-provider"};
function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), "momo-pi-session-"));
  const filename = join(directory, "momo.db");
  const stores = [];
  const db = new DatabaseSync(filename);
  // Windows keeps the database and its WAL locked until every handle closes.
  t.after(() => {
    for (const store of stores) store.close();
    db.close();
    rmSync(directory, {recursive: true, force: true});
  });
  db.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY,generation INTEGER); INSERT INTO sessions VALUES('live',5)");
  const open = (values = scope, path = filename) => {
    const store = new SqliteSessionStore(path, values);
    stores.push(store);
    return new SqliteSessionManager(store);
  };
  return {db, open, directory};
}
const call = (id) => ({role:"assistant",content:[{type:"toolCall",id,name:"read",arguments:{}}]});
const result = (id, size) => ({role:"toolResult",toolCallId:id,toolName:"read",content:[{type:"text",text:"a".repeat(size)}]});

test("Pi tree, current leaf and paired tool output survive restart; a new run starts empty",t=>{
  const {open}=setup(t);
  const a=open();
  const user=a.appendMessage({role:"user",content:"first"});
  const one=a.appendMessage(call("a"));
  const out=a.appendMessage(result("a",80));
  a.branch(user);
  a.appendMessage({role:"assistant",content:[{type:"text",text:"second branch"}]});
  a.branch(out);
  assert.deepEqual(open().getBranch().map(e=>e.id),[user,one,out]);
  assert.deepEqual(open().buildSessionContext().messages,a.buildSessionContext().messages);
  assert.equal(open({...scope,runId:"second"}).getEntries().length,0);
  assert.throws(()=>open({...scope,audience:"qq:999"}), /scope/);
  a.resetLeaf();
  assert.deepEqual(open().buildSessionContext().messages,[]);
});

test("replaced files, generation changes and overlapping session writers fail closed",t=>{
  const {open, db, directory} = setup(t);
  const m=open(), concurrent=open();
  m.appendMessage({role:"user",content:"world"});
  assert.throws(()=>concurrent.appendMessage({role:"user",content:"stale"}), /concurrently/);
  db.exec("UPDATE sessions SET generation=6");
  assert.throws(()=>m.getEntries(), /generation/);

  // Switch the path while SQLite holds the original file open, including on Windows.
  const alias = join(directory, "current");
  const original = mkdtempSync(join(directory, "original-"));
  const replacement = mkdtempSync(join(directory, "replacement-"));
  const session = {...scope, generation: 6, runId: "fresh"};
  symlinkSync(original, alias, "junction");
  const fresh = open(session, join(alias, "momo.db"));
  fresh.appendMessage({role: "user", content: "before"});
  assert.equal(fresh.getEntries().length, 1);
  // Open the second database by its own path so the WALs cannot alias.
  const next = open(session, join(replacement, "momo.db"));
  unlinkSync(alias);
  symlinkSync(replacement, alias, "junction");
  try {
    assert.throws(() => fresh.getEntries(), /storage was replaced/);
    assert.throws(() => fresh.appendMessage({role: "user", content: "stale"}), /storage was replaced/);
    assert.equal(next.getEntries().length, 0);
  } finally {
    unlinkSync(alias);
    symlinkSync(original, alias, "junction");
  }
});

test("a failed batch cannot publish half a prompt or advance the in-memory leaf", t => {
  const {open, db} = setup(t);
  const manager = open();
  const first = manager.appendMessage({role: "system", content: "initial"});
  db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON pi_harness_entries
           WHEN json_extract(NEW.body, '$.message.content') = 'bad'
           BEGIN SELECT RAISE(ABORT, 'write failed'); END;`);
  assert.throws(() => manager.appendMessages([
    {role: "system", content: "new instructions"}, {role: "user", content: "bad"},
  ]), /write failed/);
  assert.equal(manager.getLeafId(), first);
  assert.equal(open().getEntries().length, 1);
  const next = manager.appendMessages([{role: "system", content: "changed"}, {role: "user", content: "ok"}]);
  const restored = open();
  assert.equal(restored.getLeafId(), next);
  assert.deepEqual(restored.getBranch().map(row => row.message.content), ["initial", "changed", "ok"]);
});

test("reading a compacted receipt exposes no mutable reference to its original", t => {
  const manager = setup(t).open();
  const receipt = {deliveryStatus: "provider_accepted"};
  const id = manager.appendMessage({...result("r", 4096), momoResultContext: {receipt}});
  manager.offloadResult(id);
  const first = manager.readResult(id, 0, 1);
  first.receipt.deliveryStatus = "changed";
  assert.deepEqual(manager.readResult(id, 1, 1).receipt, receipt);
});

test("soft compact never awaits the summarizer; atomically retains appended suffix, pairing and SQLite history",async t=>{
  const m=setup(t).open();
  m.appendMessage({role:"system",content:"momo"});
  m.appendMessage({role:"user",content:"identify a tool"});
  for (const id of ["a","b","c"]) { m.appendMessage(call(id)); m.appendMessage(result(id,1150)); }
  let release, calls=0;
  const metrics=[];
  const compact = new ActiveCompaction({manager:m,store:m.store,windowTokens:5950,reserveTokens:1024,
    summarize:async()=>{calls++; return new Promise(r=>release=r);},onMetric:x=>metrics.push(x)});
  t.after(()=>compact.close());
  assert.deepEqual(await compact.prepare(),{});
  assert.equal(calls,1);
  m.appendMessage(call("d")); m.appendMessage(result("d",100));
  release("Read two documents");
  await new Promise(r=>setImmediate(r));
  const {messages}=await compact.prepare();
  assert.ok(messages?.some(x=>x.role==="compactionSummary"&&x.summary==="Read two documents"));
  assert.deepEqual(messages?.filter(x=>x.role==="toolResult").map(x=>x.toolCallId),["c","d"]);
  assert.equal(metrics[0].waitedMs,0);
  assert.equal(metrics[1].waitedMs,0);
  assert.ok(m.getEntries().some(e=>e.message?.toolCallId==="a"));
});

test("branch movement invalidates a frozen prefix even if the old leaf is restored",async t=>{
  const m=setup(t).open();
  for (const id of ["a","b","c"]) {m.appendMessage(call(id));m.appendMessage(result(id,900));}
  let release;
  const compact = new ActiveCompaction({manager:m,store:m.store,windowTokens:4700,reserveTokens:900,
    summarize:()=>new Promise(r=>release=r)});
  t.after(()=>compact.close());
  await compact.prepare();
  const leaf=m.getLeafId();
  m.resetLeaf();m.branch(leaf);
  release("invalid");
  await new Promise(r=>setImmediate(r));
  await compact.prepare();
  assert.ok(!m.getEntries().some(e=>e.type==="compaction"));
});

test("oversized current tool result is recoverable in pages without exposing other branches",async t=>{
  const m=setup(t).open();
  const user=m.appendMessage({role:"user",content:"read"});
  m.appendMessage(call("a"));const id=m.appendMessage(result("a",12000));
  const compact = new ActiveCompaction({manager:m,store:m.store,windowTokens:3000,reserveTokens:800,summarize:async()=>""});
  t.after(()=>compact.close());
  const {messages}=await compact.prepare();
  assert.ok(messages?.at(-1)?.content[0].text.includes(id));
  assert.equal(m.readResult(id,0,2000).text.length,2000);
  m.branch(user);
  assert.throws(()=>m.readResult(id), /Unknown/);
  assert.throws(()=>m.readResult(user), /Unknown/);
});

test("single oversized input and hard wait never pass an over-budget request",async t=>{
  const m=setup(t).open();
  m.appendMessage({role:"user",content:"x".repeat(20000)});
  const c = new ActiveCompaction({manager:m,store:m.store,windowTokens:1500,reserveTokens:800,summarize:async()=>""});
  t.after(()=>c.close());
  await assert.rejects(c.prepare(), /budget/);
});

test("private provider chain, secrets and inline pixels stay request-local, even in tool details", t=>{
  const {open,db}=setup(t), m=open();
  const msg={...call("x"), reasoning_content:"secret-chain",content:[
    {type:"thinking", thinking:"private-cot",thinkingSignature:"secret-signature"},
    {type:"toolCall",id:"x",name:"read",thoughtSignature:"hidden",arguments:{keyId:"public",apiKey:"private-key"}},
  ]};
  m.appendMessage(msg);
  m.appendMessage({...result("x",1),content:[
    {type:"text",text:"public part"}, {type:"text",text:'{"dataBase64":"binary-in-text","label":"hello"}'},
    {type:"image",data:"private-image",mimeType:"image/png"}],details:{authorization:"private-token"}});
  assert.deepEqual(m.buildSessionContext().messages[0],msg);
  const stored = db.prepare("SELECT body FROM pi_harness_entries").all().map(x=>x.body).join("");
  for(const privateData of ["private-cot","secret-chain","secret-signature","hidden","private-key","binary-in-text","private-token","private-image"]) {
    assert.ok(!stored.includes(privateData), privateData);
  }
  const rows=open().buildSessionContext().messages;
  assert.equal(rows[0].content[0].id,"x");
  assert.equal(rows[1].toolCallId,"x");
  assert.equal(rows[1].content[0].text,"public part");
});

test("soft candidate is discarded on forgetting; no expired result can be paged",async t=>{
  const {open,db}=setup(t), m=open();
  for(const id of ["a","b","c"]){m.appendMessage(call(id)); m.appendMessage(result(id,900));}
  let ready;
  const c=new ActiveCompaction({manager:m,store:m.store,windowTokens:4700,reserveTokens:900,summarize:()=>new Promise(r=>ready=r)});
  t.after(()=>c.close());
  await c.prepare();
  db.exec("UPDATE pi_harness_sessions SET revoked=1");
  ready("forgotten summary");
  await new Promise(r=>setImmediate(r));
  await assert.rejects(c.prepare(),/scope/);
  assert.throws(()=>m.getBranch(),/scope/);
});

test("final guarded image materialization can fit a projection whose placeholder estimate exceeds 32k",async t=>{
  const m=setup(t).open();
  m.appendMessage({role:"user",content:[{type:"image",data:"x",mimeType:"image/png"},{type:"image",data:"y",mimeType:"image/png"}]});
  const guarded = new ActiveCompaction({manager:m,store:m.store,windowTokens:32768,reserveTokens:4096,requestBudgetGuard:true,summarize:async()=>""});
  t.after(()=>guarded.close());
  assert.deepEqual(await guarded.prepare(),{});
});

test("compaction retains the folded upstream system prompt, and ignores changed policy",async t=>{
  const m=setup(t).open();
  m.appendMessage({role:"system",content:"base",timestamp:1,sections:{persona:"old"}});
  m.appendMessage({role:"system",content:"next",timestamp:2,sections:{persona:"new"}});
  for (const id of ["a","b","c"]) {m.appendMessage(call(id));m.appendMessage(result(id,900));}
  let policy="one", done;
  const c = new ActiveCompaction({manager:m,store:m.store,windowTokens:4750,reserveTokens:900,
    policyVersion:()=>policy,summarize:()=>new Promise(r=>done=r)});
  t.after(()=>c.close());
  await c.prepare();
  done("first");
  policy="two";
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(await c.prepare(),{});
  done("second");
  await new Promise(r=>setImmediate(r));
  const projection=await c.prepare();
  assert.equal(projection.messages[0].content,"base\n\nnext");
  assert.equal(projection.messages[0].sections.persona,"new");
  assert.ok(projection.messages.some(msg=>msg.role==="compactionSummary"&&msg.summary==="second"));
});

test("200 ordinary streaming steps do not wait for slow background summaries",async t=>{
  const {open} = setup(t);
  const m=open();
  m.appendMessage({role:"user",content:"A long task"});
  const metrics=[];
  let calls=0;
  const compact = new ActiveCompaction({manager:m,store:m.store,windowTokens:26000,reserveTokens:3000,
    summarize:async()=>{calls++;await new Promise(r=>setTimeout(r,5));return "Synthetic compacted tool steps";},
    onMetric: x=>metrics.push(x)});
  t.after(()=>compact.close());
  for (let i=0;i<200;i++) {
    const id=String(i);
    m.appendMessage(call(id));m.appendMessage(result(id,320));
    await compact.prepare();
    await new Promise(r=>setTimeout(r,1));
  }
  assert.equal(metrics.length,200);
  assert.ok(calls>2);
  assert.ok(metrics.filter(x=>x.published).length>2);
  assert.equal(metrics.filter(x=>x.hard || x.rejected || x.offloaded).length,0);
  assert.equal(Math.max(...metrics.map(x=>x.waitedMs)),0);
});

test("a hung summary is bounded on emergency path and prompt cancellation stops a waiter",async t=>{
  const m=setup(t).open();
  for(const id of ["a","b","c"]){m.appendMessage(call(id));m.appendMessage(result(id,120));}
  const c=new ActiveCompaction({manager:m,store:m.store,windowTokens:1024,reserveTokens:300,
    maxWaitMs:10,summarize:()=>new Promise(()=>{})});
  t.after(()=>c.close());
  await assert.rejects(c.prepare(),/timed out/);
  const pending=c.prepare();
  c.close();
  await assert.rejects(pending,/cancelled/);
});

test("active compaction keeps the latest user instruction verbatim across publication and SQLite reload", t => {
  const {open}=setup(t);
  const manager=open();
  manager.appendMessage({role:"user",content:"earlier conversation"});
  manager.appendMessage(call("old"));manager.appendMessage(result("old",100));
  manager.appendMessage({role:"user",content:"Only use the preview, keep the selected item pending."});
  for (const id of ["first","second"]) {manager.appendMessage(call(id));manager.appendMessage(result(id,100));}
  const tail=manager.appendMessage(call("tail"));manager.appendMessage(result("tail",100));
  manager.appendCompaction("Reviewed the first two results.",tail,700,{},true);
  const second=manager.appendMessage(call("final-check"));manager.appendMessage(result("final-check",100));
  manager.appendCompaction("Checks are complete.",second,300,{},true);
  const restored=open().buildSessionContext().messages;
  assert.deepEqual(restored.filter(r=>r.role==="user").map(r=>r.content),["Only use the preview, keep the selected item pending."]);
  assert.deepEqual(restored.filter(r=>r.role==="toolResult").map(r=>r.toolCallId),["final-check"]);
});

test("shrinking a result page keeps real bytes and a cursor into the original result", t => {
  const m = setup(t).open();
  m.appendMessage(call("original"));
  const raw = "n".repeat(66) + "🎨".repeat(2000);
  const original = m.appendMessage({...result("original",0),content:[{type:"text",text:raw}]});
  const args={entryId:original,offset:3,limit:2000};
  m.appendMessage({role:"assistant",content:[{type:"toolCall",id:"page-call",name:"harness_result_read",arguments:args}]});
  const page = m.readResult(original,3,2000);
  const id = m.appendMessage({role:"toolResult",toolCallId:"page-call",toolName:"harness_result_read",
    content:[{type:"text",text:JSON.stringify(page)}],isError:false});
  const expectedPreview={entryId:original,text:raw.slice(3,66),nextOffset:66};
  const wireBytes=Buffer.byteLength(JSON.stringify(JSON.stringify(expectedPreview)));
  assert(m.fitResultPage(m.getEntry(id),JSON.stringify(page),wireBytes));
  const visible=JSON.parse(m.buildSessionContext().messages.at(-1).content[0].text);
  assert.equal(visible.entryId,original);
  assert.equal(visible.text,raw.slice(3,visible.nextOffset));
  assert.equal(visible.nextOffset,66);
  assert.equal(m.readResult(original,visible.nextOffset,1).text,"🎨");
  assert.throws(()=>m.readResult(id),/Unknown tool result/);
});

test("turn-only quotes remain pageable without leaking into summaries, page edits or a reopened journal", async t=>{
  const {open,db}=setup(t), m=open();
  const plain = '{"momoRunLocal":true,"content":"user literal"}';
  m.appendMessage({role:"user",content:plain});
  m.appendMessage({role:"user",content:"private input",momoRunLocal:true});
  m.appendMessage({role:"assistant",content:[{type:"toolCall",name:"qq_read",id:"original",momoRunLocal:true,
    arguments:{operation:"forward",forwardElementId:"private-card",forwardPath:[3]}}]});
  const secret = "private attachment text ".repeat(120);
  const original=m.appendMessage({...result("original",0),momoRunLocal:true,
    content:[{type:"text",text:secret}]});
  const args={entryId:original,offset:0,limit:2000};
  m.appendMessage({role:"assistant",content:[{type:"toolCall",id:"page",name:"harness_result_read",arguments:args}]});
  const page=JSON.stringify(m.readResult(original,0,2000));
  const id=m.appendMessage({role:"toolResult",toolCallId:"page",toolName:"harness_result_read",
    content:[{type:"text",text:page}],isError:false});
  assert(m.fitResultPage(m.getEntry(id),page,250));
  const live=m.buildSessionContext().messages;
  assert(live.at(-1).content[0].text.includes("private attachment"));
  assert.equal(m.readResult(original,2000).text, secret.slice(2000));
  const sensitive = /private attachment|private input|private-card|forwardElementId|forwardPath|observedForwards/;
  assert.match(JSON.stringify(live),/private-card/);
  m.appendMessage(call("history"));
  m.appendMessage({...result("history",0), toolName:"history_read", momoRunLocal:true,
    content:[{type:"text",text:JSON.stringify({observedForwards:[{forwardElementId:"private-card"}]})}]});
  m.appendMessage(call("finish"));
  m.appendMessage(result("finish",60));
  const batches = [];
  const compaction = new ActiveCompaction({manager:m,store:m.store,windowTokens:4096,reserveTokens:512,
    requestBudgetGuard:true, summarize:async rows => {batches.push(rows); return "Opened a scoped record.";}});
  t.after(()=>compaction.close());
  await compaction.prepare({hostPreflight:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(batches.length,1);
  assert.equal(batches[0].at(-1).toolCallId,"history");
  for (const rows of [durableValue(live),open().buildSessionContext().messages,batches[0]]) {
    assert.equal(rows[0].content,plain);
    assert.doesNotMatch(JSON.stringify(rows),sensitive);
    assert.deepEqual(rows[2].content,[{type:"toolCall",name:"qq_read",id:"original",arguments:{}}]);
    assert.equal(rows[3].toolCallId,"original");
    assert.deepEqual(rows[4].content,[{type:"toolCall",name:"harness_result_read",id:"page",arguments:{}}]);
    assert.equal(rows[5].toolCallId,"page");
  }
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT body FROM pi_harness_entries").all()),sensitive);
});

test("maintenance never sends a whole oversized transcript to its own summarizer",async t=>{
  const m=setup(t).open();
  m.appendMessage({role:"user",content:"Keep this instruction."});
  for(let i=0;i<12;i++){
    m.appendMessage(call(String(i)));
    m.appendMessage(result(String(i),550));
  }
  const batches=[];
  const c=new ActiveCompaction({manager:m,store:m.store,windowTokens:4096,reserveTokens:512,requestBudgetGuard:true,
    summarize:async rows=>{
      const ids=rows.filter(r=>r.role==="toolResult").map(r=>r.toolCallId);
      batches.push(ids);
      assert(ids.length>0 && ids.length<11);
      assert.deepEqual(ids,rows.filter(r=>r.role==="assistant").map(r=>r.content[0].id));
      return "Summarized confirmed earlier results.";
    }});
  t.after(()=>c.close());
  await c.prepare({hostPreflight:true});
  await new Promise(r=>setImmediate(r));
  const {messages}=await c.prepare({hostPreflight:true});
  assert(batches.length && messages.some(r=>r.role==="compactionSummary"));
  assert.equal(messages.at(-1).toolCallId,"11");
});

test("a large fixed catalog does not resummarize a few small receipts", async t => {
  const m = setup(t).open();
  const instruction = "Inspect the form. ".repeat(100);
  m.appendMessage({role: "user", content: instruction});
  for (const id of ["a", "b"]) {
    m.appendMessage(call(id));
    m.appendMessage(result(id, 42));
  }
  const jobs=[];
  const c = new ActiveCompaction({
    manager:m, store:m.store, windowTokens:16384, reserveTokens:2048,
    requestBudgetGuard:true, overheadTokens:()=>10000,
    summarize:async rows=>{jobs.push(rows);return "Inspected."},
  });
  t.after(()=>c.close());
  await c.prepare({hostPreflight:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(jobs.length,0);
  assert.equal(c.hasCandidate,false);

  // The same budget must still recover once a large, completed prefix exists.
  m.appendMessage(call("c")); m.appendMessage(result("c",1800));
  m.appendMessage(call("d")); m.appendMessage(result("d",20));
  await c.prepare({hostPreflight:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(jobs.length,1);
  assert.equal(c.hasCandidate,true);
  const {messages}=await c.prepare({hostPreflight:true});
  assert(messages.some(row=>row.role==="user" && row.content===instruction));
  assert.equal(messages.at(-1).toolCallId,"d");
});

test("pressure pages earlier receipts before a newly observed control, even as version IDs grow", async t=>{
  const m=setup(t).open();
  const observation = version => JSON.stringify({view:"status",pixelsFollow:false,version,focus:{role:"AXCheckBox",enabled:true}});
  for (const batch of [["9"], ["10","11"]]) {
    m.appendMessage({role:"assistant",content:batch.flatMap(id=>call(id).content)});
    for (const id of batch)
      m.appendMessage({...result(id,0),content:[{type:"text",text:observation(Number(id))}]});
  }
  const c = new ActiveCompaction({
    manager:m, store:m.store, windowTokens:32768, reserveTokens:4096, requestBudgetGuard:true,
    summarize:async()=>"",
  });
  t.after(()=>c.close());
  const {messages}=await c.prepare({hostPreflight:true,compactBy:45});
  assert.deepEqual(messages.slice(-2).map(msg=>msg.content[0].text),[observation(10),observation(11)]);
  const reference=messages.find(msg=>msg.toolCallId==="9").content[0].text;
  assert.match(reference,/^entryId=/);
  assert.equal(m.readResult(reference.slice(8)).text,observation(9));

  // No earlier results remain. Never push an over-budget batch to the provider.
  const next=await c.prepare({hostPreflight:true,compactBy:80});
  for (const row of next.messages.slice(-2)) {
    const handle=row.content[0].text;
    assert.match(handle,/^entryId=/);
    assert.equal(m.readResult(handle.slice(8)).text,observation(Number(row.toolCallId)));
  }
});

test("a host request for hard recovery bypasses the speculative savings threshold", async t=>{
  const m=setup(t).open();
  for(const id of ["a","b"]){m.appendMessage(call(id));m.appendMessage(result(id,1));}
  let calls=0;
  const c=new ActiveCompaction({
    manager:m,store:m.store,windowTokens:32768,reserveTokens:4096,
    requestBudgetGuard:true, summarize:async()=>{calls++;return "Step A."},
  });
  t.after(()=>c.close());
  const {messages}=await c.prepare({hostPreflight:true,compactBy:40});
  assert.equal(calls,1);
  assert(messages.some(row=>row.role==="compactionSummary"));
  assert.equal(messages.at(-1).toolCallId,"b");
});

test("window inputs and their pages retain only typed outcomes in SQLite and background summaries", async t=>{
  const {open,db}=setup(t), m=open();
  const user = '{"momoRunLocal":true,"name":"computer_action","text":"ordinary player quote"}';
  m.appendMessage({role:"user",content:user});
  const draft = "SYNTHETIC-DRAFT";
  const fields = {version:21, action:"type", text:draft, x:314, y:159, key:"shiftTab", after:"overview"};
  m.appendMessage({role:"assistant",content:[{type:"toolCall",name:"computer_action",id:"send",arguments:fields}]});
  const body = {view:"overview", executed:true, verified:false, changed:true, checked:true,
    title:"SYNTHETIC-TITLE".repeat(200), sourceRect:{x:5,y:3}, windowId:77, version:23,
    data:"SYNTHETIC-IMAGE", focus:{label:"SYNTHETIC-LABEL"}, path:"SYNTHETIC-PATH"};
  const original = m.appendMessage({...result("send",0), toolName:"computer_action",
    content:[{type:"text",text:JSON.stringify(body)}]});
  const pageArgs={entryId:original, offset:0, limit:1800};
  m.appendMessage({role:"assistant",content:[{type:"toolCall",id:"page",name:"harness_result_read",arguments:pageArgs}]});
  const page=JSON.stringify(m.readResult(original,0,1800));
  const id=m.appendMessage({role:"toolResult",toolCallId:"page",toolName:"harness_result_read",
    content:[{type:"text",text:page}],isError:false});
  assert(m.fitResultPage(m.getEntry(id),page,340));
  const live = m.buildSessionContext().messages;
  assert.deepEqual(live[1].content[0].arguments, fields);
  assert.equal(JSON.parse(live[2].content[0].text).version,23);
  assert.match(live.at(-1).content[0].text,/SYNTHETIC-TITLE/);
  m.offloadResult(original);
  m.appendMessage(call("more"));
  m.appendMessage(result("more",800));
  m.appendMessage(call("finish"));
  m.appendMessage(result("finish",50));
  const batches=[];
  const compact = new ActiveCompaction({manager:m,store:m.store,windowTokens:3700,reserveTokens:512,
    requestBudgetGuard:true, summarize:async rows=>{batches.push(rows);return "One unverified input."; }});
  t.after(()=>compact.close());
  await compact.prepare({hostPreflight:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(batches.length,1);
  const sensitive=/SYNTHETIC-|shiftTab|sourceRect|windowId|\bversion\b/;
  const persisted = open().getEntries();
  for (const rows of [durableValue(live), persisted.filter(e=>e.message).map(e=>e.message), batches[0]]) {
    assert.equal(rows[0].content,user);
    assert.doesNotMatch(JSON.stringify(rows),sensitive);
    assert.deepEqual(rows[1].content,[{type:"toolCall",name:"computer_action",id:"send",arguments:{action:"type"}}]);
    assert.equal(rows[2].toolCallId,"send");
    assert.deepEqual(JSON.parse(rows[2].content[0].text),{view:"overview",executed:true,verified:false,changed:true});
    assert.deepEqual(rows[3].content[0].arguments,{});
    assert.equal(rows[4].toolCallId,"page");
  }
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT body FROM pi_harness_entries").all()),sensitive);
  assert.doesNotMatch(JSON.stringify(open().buildSessionContext().messages),sensitive);
});

test("only known window facts survive, including checks, refusals and unresolved writes", () => {
  for (const [body, expected] of [
    [{verified:true, executed:false, checked:false, label:"secret"}, {verified:true, executed:false, checked:false}],
    [{indicated:true, executed:false, verified:false}, {indicated:true, executed:false, verified:false}],
    [{executed:true, verified:false, readback:"unavailable"}, {executed:true, verified:false, readback:"unavailable"}],
    [{ok:false, code:"REVIEW_SEND", error:"secret"}, {ok:false, handedBack:true}],
    [{ok:false, code:"secret", checked:"secret", changed:"false", view:["overview"]}, {ok:false}],
    [null, {}],
  ]) {
    const input = {role:"toolResult",toolName:"computer_action",toolCallId:"id",
      content:[{type:"text",text:JSON.stringify(body)}]};
    const saved = durableValue(input);
    assert.deepEqual(JSON.parse(saved.content[0].text),expected);
    assert.deepEqual(durableValue(saved), saved);
  }
  for (const name of ["computer_request","computer_observe","computer_release","computer_targets","screen_observe"]) {
    const args = {query:"window label", application:"private editor", version:55, x:888};
    const record = {name,type:"toolCall",arguments:args,id:"a"};
    assert.deepEqual(durableValue(record).arguments,{});
    assert.deepEqual(durableValue({...record,name:"unrelated"}).arguments,args);
  }
  const invalid = {role:"toolResult",toolName:"computer_action",toolCallId:"id",isError:true,
    content:[{type:"text",text:'{"verified":true,"checked":false}'}]};
  assert.deepEqual(JSON.parse(durableValue(invalid).content[0].text),{ok:false});
  const malformed = {...invalid,isError:false,content:[{type:"text",text:"bad diagnostics"}]};
  assert.deepEqual(JSON.parse(durableValue(malformed).content[0].text),{});
  const spoof = {type:"toolCall",name:"computer_action",arguments:{action:"secret",text:"secret"},id:"z"};
  assert.deepEqual(durableValue(spoof).arguments,{});
});
