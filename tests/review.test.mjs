import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { selectReply, parseJobs, weeklyRemaining, decode } from "../skills/astra/scripts/protocol.mjs";
import { runReview, tickets, withTurn } from "../skills/astra/scripts/review_v1.0_261219.mjs";

const low = {model:"GPT-6.2 Astra",effort:"low"};
const config={profileId:"test",dotUrl:"https://chatgpt.com/dots/example",model:low.model};
const jobs=[{id:"alpha",prompt:"review A"},{id:"beta",prompt:"review B"}];
const batch=JSON.stringify(jobs);
const output=(id,extra={})=>({id,status:"ok",...low,output:"hello "+id,...extra});
const wrap = text => ({done:true,marked:true,text,images:[]});
const json = rows => wrap(JSON.stringify(rows));
const answer = () => wrap("A\nModel: GPT-6.2 Astra / effort: low");
const script=fileURLToPath(new URL("../skills/astra/scripts/dastra.mjs",import.meta.url));

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"dastra-test-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const project=path.join(root,"workspace"); fs.mkdirSync(project);
  const sent=[];
  const io={root:path.join(root,"sessions"),location:p=>p,remaining:()=>45,
    dispatch:(id,msg)=>{sent.push([id,msg]);return answer();},read:()=>answer()};
  const run=(options={},text="test prompt",cfg=config)=>runReview({project,cmd:"ask",effort:"low",...options},cfg,text,io);
  const log=()=>fs.readFileSync(path.join(io.root,fs.readdirSync(io.root)[0],"usage.jsonl"),"utf8").trim().split("\n").map(JSON.parse);
  return {root,project,io,sent,run,log};
}

test("CLI version and invalid commands work with no profile",t=>{
  const f=fixture(t);
  const proc=(...args)=>spawnSync(process.execPath,[script,...args],{encoding:"utf8",env:{...process.env,HOME:f.root,USERPROFILE:f.root}});
  assert.equal(proc("--version").stdout.trim(),"v1.0_261219");
  assert.equal(proc("ask","--model","wrong").status,2);
  assert.equal(proc("retry","../wrong").status,2);
});
test("explicit 6.3 overrides 6.2 without touching stored default",t=>{
  const f=fixture(t);
  f.io.dispatch=(id,msg)=>{assert.match(msg,/GPT-6.3 Astra subagent at effort high/);return wrap("ok\nModel: gpt-6.3-astra / effort: high")};
  const r=f.run({model:"GPT-6.3 Astra",effort:"high"});
  assert.equal(r.rows[0].spec,"reported"); assert.equal(config.model,low.model);
});
test("model mismatch cannot pass or fill cache",t=>{
  const f=fixture(t);
  const opts={model:"GPT-6.3 Astra",noFiles:true,cache:true};
  assert.equal(f.run(opts).rows[0].reason,"model-or-effort");
  assert.equal(f.run(opts).cached,0); assert.equal(f.sent.length,2);
});
test("unreported model never populates cache",t=>{
  const f=fixture(t); f.io.dispatch=()=>wrap("text");
  for(let i=0;i<2;i++) assert.equal(f.run({cache:true,noFiles:true}).rows[0].spec,"unknown");
  assert.deepEqual(f.log().map(x=>x.sends),[1,1]);
});
test("only one complete Dot row can own text and attachments",()=>{
  for(const kind of ["ASTRA","DURI"]){
    const row=(id)=>({dot:true,text:kind+"_BEGIN_"+id+"\ntext "+id+"\n"+kind+"_DONE_"+id,imgs:[{src:id}]});
    const a=row("r1"), b=row("r2");
    assert.deepEqual(selectReply([a,b],"r1",kind),{done:true,marked:true,text:"text r1",images:a.imgs});
    for(const messages of [[b],[{...a,dot:false}],[b,{...a,text:"A\n"+kind+"_DONE_r1"}],
      [{...a,text:kind+"_BEGIN_r1\nA"},b,{...a,text:kind+"_DONE_r1"}],
      [{...a,text:a.text+"\n"+b.text}],[{...a,text:a.text.replace("r1","r10")}]]){
      assert.deepEqual(selectReply(messages,"r1",kind),{done:false,marked:false,text:"",images:[]});
    }
  }
});
test("browser parser self-contained and handles decorated markers",()=>{
  const parser=Function("return ("+selectReply.toString()+")")();
  assert.equal(parser([{dot:true,text:"**ASTRA_BEGIN_ra**\nOK\n**ASTRA_DONE_ra**"}],"ra").text,"OK");
});
test("validates batch bounds, effort, IDs and duplicate prompts before send",t=>{
  const f=fixture(t);
  for(const invalid of [[],[jobs[0],jobs[0]],[{id:"../a",prompt:"x"}],Array.from({length:7},(_,i)=>({id:"j"+i,prompt:""+i}))])
    assert.throws(()=>parseJobs(JSON.stringify(invalid),true));
  assert.throws(()=>f.run({effort:"other"}));
  assert.throws(()=>f.run({cmd:"batch"},JSON.stringify([jobs[0],{...jobs[1],prompt:"review A"}])));
  assert.equal(f.sent.length,0);
});
test("six parallel job instructions, one send, reverse-order results, no project path",t=>{
  const f=fixture(t); const js=Array.from({length:6},(_,i)=>({id:"a"+i,prompt:"test "+i}));
  f.io.dispatch=(id,msg)=>{
    assert.ok(!msg.includes(f.project));assert.match(msg,/6 independent.*in parallel/);
    return json(js.map(j=>output(j.id)).reverse());
  };
  const r=f.run({cmd:"batch",noFiles:true},JSON.stringify(js));
  assert.deepEqual(r.rows.map(x=>x.id),js.map(x=>x.id));
  assert.equal(f.log()[0].sends,1);
});
test("partial batch retries only missing jobs once and rejects changed input",t=>{
  const f=fixture(t);f.io.dispatch=()=>json([output("alpha")]);
  const first=f.run({cmd:"batch"},batch);
  assert.deepEqual(first.rows.map(x=>x.status),["ok","failed"]);
  const opts={cmd:"retry",id:first.id};
  assert.throws(()=>f.run(opts,batch.replace("review A","D")),/original/);
  f.io.dispatch=(id,msg)=>{assert.ok(!msg.includes("review A"));assert.ok(msg.includes("review B"));return json([output("beta")])};
  assert.equal(f.run(opts,batch).rows[0].id,"beta");
  assert.throws(()=>f.run(opts,batch),/already/);
});
test("unknown and duplicate response IDs or malformed JSON never silently pass",()=>{
  for (const v of ["{}",JSON.stringify([output("foreign")]),JSON.stringify([output("beta"),output("beta")]),"invalid"])
    assert.throws(()=>decode(v,{jobs,batch:true}));
});
test("explicit per-job error keeps its successful sibling",t=>{
  const f=fixture(t); f.io.dispatch=()=>json([output("beta",{status:"error"}),output("alpha")]);
  assert.deepEqual(f.run({cmd:"batch"},batch).rows.map(r=>r.status),["ok","failed"]);
});
test("ambiguous delivery blocks duplicate sends until read by ID",t=>{
  const f=fixture(t); let key;
  f.io.dispatch=id=>{key=id;throw Error("unknown")};
  assert.throws(()=>f.run(),/uncertain/);
  assert.throws(()=>f.run(),/Unresolved/);
  f.io.remaining=()=>{throw Error("read must not need quota")};
  f.io.read=id=>{assert.equal(id,key);return answer()};
  assert.equal(f.run({cmd:"read",id:key}).rows[0].status,"ok");
  f.io.remaining=()=>50; f.io.dispatch=answer;
  assert.equal(f.run().rows[0].status,"ok");
});
test("missing markers and uncertain read never release the duplicate guard",t=>{
  const f=fixture(t); let id;
  f.io.dispatch=x=>{id=x;return {done:true,marked:false,text:"foreign"}};
  assert.throws(()=>f.run(),/Unconfirmed/);
  f.io.read=()=>({done:false});
  assert.throws(()=>f.run({cmd:"read",id}),/Unconfirmed/);
  assert.throws(()=>f.run(),/Unresolved/);
});
test("confirmed unsent draft is not counted as a sent request",t=>{
  const f=fixture(t);
  f.io.dispatch=()=>{throw Object.assign(Error("draft"),{notSent:true})};
  assert.throws(()=>f.run(),/draft/);f.io.dispatch=answer; f.run();
  assert.deepEqual(f.log().map(r=>r.sends),[0,1]);
});
test("Korean and English weekly limits, reset line, ambiguous values and five-hour limits",()=>{
  assert.equal(weeklyRemaining("주간 사용 한도\n2일 17시간 후 초기화됩니다\n14% 남음\n최근 플랜"),14);
  assert.equal(weeklyRemaining("Weekly usage limit\nResets on Friday\n7.5% remaining"),7.5);
  for (const s of ["5시간 사용 한도\n83% 남음","주간 사용 한도\n5시간 사용 한도 80% 남음","Weekly limit 102% remaining","Weekly limit 20% left 30% left","Weekly limit 14% left Weekly limit 40% left"])
    assert.equal(weeklyRemaining(s),null);
});
test("missing, equal and below threshold stop before AI, saved limit cannot be lowered",t=>{
  const f=fixture(t);
  for(const v of [null,0,10,12,NaN,104]) {
    f.io.remaining=()=>v;
    assert.throws(()=>f.run({stopAt:1},"x",{...config,stopAt:12}),e=>e.exit===17);
  }
  assert.equal(f.sent.length,0);assert.ok(f.log().every(row=>row.state==="stopped"));
});
test("log captures after-measurement failure without discarding a good reply, no prompt text",t=>{
  const f=fixture(t);let calls=0;
  f.io.remaining=()=>{if(calls++)throw Error("meter");return 14};
  f.run({stopAt:12},"secret example");
  const [event]=f.log();
  assert.equal(event.before,14);assert.equal(event.after,null);assert.equal(event.sends,1);
  assert.ok(!JSON.stringify(event).includes("secret example"));
});
test("cache follows file bytes, project and account, no quota read on hit",t=>{
  const f=fixture(t);
  const input=path.join(f.project,"a.txt");fs.writeFileSync(input,"v1");
  const opts={cache:true,inputs:["a.txt"]};
  assert.equal(f.run(opts).cached,0);
  f.io.remaining=()=>null;assert.equal(f.run(opts).cached,1);f.io.remaining=()=>25;
  fs.writeFileSync(input,"v2");assert.equal(f.run(opts).cached,0);
  assert.equal(f.run(opts,"test prompt",{...config,profileId:"other"}).cached,0);
  const other=path.join(f.root,"other");fs.mkdirSync(other);fs.writeFileSync(path.join(other,"a.txt"),"v2");
  assert.equal(f.run({...opts,project:other}).cached,0);assert.equal(f.sent.length,4);
  assert.throws(()=>f.run({cache:true}),/input/);
  assert.throws(()=>f.run({...opts,inputs:["../other/a.txt"]}),/project/);
});
test("attachments prevent cache, expired entries and changed inputs are not reused",t=>{
  const f=fixture(t); const file=path.join(f.project,"a.txt");
  fs.writeFileSync(file,"one");const opts={cache:true,inputs:["a.txt"],ttl:1};
  f.io.dispatch=()=>({...answer(),images:[{messageId:"image"}]});f.run(opts);
  f.io.dispatch=()=>{fs.writeFileSync(file,"two");return answer()};
  assert.equal(f.run(opts).cached,0);fs.writeFileSync(file,"one");
  f.io.dispatch=answer;assert.equal(f.run(opts).cached,0);
  const now=Date.now; t.mock.method(Date,"now",()=>now()+2100);
  assert.equal(f.run(opts).cached,0);
});
test("priority then arrival order for live queue entries",t=>{
  const f=fixture(t);
  const ids=["2-100","0-150","1-123","0-102"].map(x=>x+"-"+process.pid+"-ra");
  ids.forEach(x=>fs.writeFileSync(path.join(f.root,x),""));
  assert.deepEqual(tickets(f.root),[ids[3],ids[1],ids[2],ids[0]]);
  assert.throws(()=>withTurn(f.root,"x",0,()=>{}),/priority/);
  assert.throws(()=>withTurn(f.root,"high",0,()=>{throw Error("fail")}),/fail/);
  assert.equal(withTurn(f.root,"normal",1000,()=>true),true);
});
test("two real processes queued against the same snapshot dispatch only once",async t=>{
  const f=fixture(t);
  const moduleURL=new URL("../skills/astra/scripts/review_v1.0_261219.mjs",import.meta.url).href;
  const child=`
    import fs from "node:fs";
    import {runReview} from ${JSON.stringify(moduleURL)};
    const io={root:${JSON.stringify(f.io.root)}, remaining:()=>60, dispatch:(id,message)=>{
      console.log("start");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000);
      return {done:true,marked:true,text:"answer"};
    }};
    try {
      runReview({cmd:"ask",project:${JSON.stringify(f.project)},noFiles:true,effort:"low"},${JSON.stringify(config)},"one",io);
      console.log("ok");
    } catch (e){console.log(e.exit,e.message)}
  `;
  const exec=()=>new Promise((resolve,reject)=>{
    const p=spawn(process.execPath,["--input-type=module","-e",child],{windowsHide:true});
    let out="";p.stdout.on("data",d=>out+=d);p.stderr.on("data",d=>out+=d);
    p.on("error",reject);p.on("close",()=>resolve(out));
  });
  const out=await Promise.all([exec(),exec()]);
  assert.equal(out.filter(x=>x.includes("start")).length,1,out.join(" / "));
  assert.equal(out.filter(x=>x.includes("16 Duplicate")).length,1,out.join(" / "));
  assert.equal(f.log().reduce((a,e)=>a+e.sends,0),1);
});
test("partial cache hit sends only the uncached job",t=>{
  const f=fixture(t);const opts={cache:true,cmd:"batch",noFiles:true};
  f.io.dispatch=()=>json([output("alpha"),output("beta")]); f.run(opts,batch);
  f.io.dispatch=(id,msg)=>{assert.ok(!msg.includes("review A"));return json([output("beta")])};
  const second=f.run(opts,batch.replace("review B","review C"));
  assert.equal(second.cached,1);assert.equal(second.rows.length,2);
});
test("changed or deleted file cannot leave a cache hit or lose the returned text",t=>{
  const f=fixture(t);const file=path.join(f.project,"x.js");fs.writeFileSync(file,"first");
  const opts={cache:true,inputs:["x.js"]};
  f.io.dispatch=(id,message)=>{assert.match(message,/x\.js/);fs.unlinkSync(file);return answer()};
  assert.equal(f.run(opts).rows[0].status,"ok");
  assert.equal(f.log()[0].cacheSkipped,"input-unavailable");
  fs.writeFileSync(file,"first");f.io.dispatch=answer;
  assert.equal(f.run(opts).cached,0);
});
test("explicit failures keep the original reason, not a usable result",t=>{
  const f=fixture(t);f.io.dispatch=id=>wrap("ASTRA_FAIL_"+id+" approval\nblocked");
  assert.equal(f.run().rows[0].reason,"approval");
});
