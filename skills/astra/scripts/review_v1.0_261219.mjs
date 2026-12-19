import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { VERSION, validateSpec, parseJobs, makeMessage, decode } from "./protocol.mjs";

export const hash = obj => createHash("sha256").update(JSON.stringify(obj)).digest("hex");
const requestId = () => "r" + randomBytes(12).toString("hex");
const fault = (message, code=2) => Object.assign(new Error(message), { exit:code });
const mkdir = dir => fs.mkdirSync(dir, { recursive:true, mode:0o700 });
function load(file) {
  try { return JSON.parse(fs.readFileSync(file,"utf8")); }
  catch (e) { if (e.code !== "ENOENT") throw e; return null; }
}
function save(file, data) {
  const temp = file + "." + requestId();
  try {
    fs.writeFileSync(temp, JSON.stringify(data) + "\n", { mode:0o600, flag:"wx" });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force:true }); }
}
function alive(pid) {
  try { process.kill(pid,0); return true; }
  catch (e) { return e.code !== "ESRCH"; }
}

const ranks = { high:0, normal:1, low:2 };
export function tickets(dir) {
  return fs.readdirSync(dir).filter(name => /^[012]-\d+-\d+-r[a-f0-9]+$/.test(name) &&
    alive(+name.split("-")[2])).sort();
}

// One scheduler per Dot. An atomic hard link elects the owner even when a
// higher priority ticket arrives while a different worker is taking the slot.
export function withTurn(root, priority, waitMs, work) {
  if (!Object.hasOwn(ranks,priority)) throw fault("Invalid priority");
  const dir = path.join(root, "queue");
  mkdir(dir);
  const start = Date.now(), id = requestId();
  const name = [ranks[priority], start, process.pid, id].join("-");
  const ticket = path.join(dir, name), active = path.join(dir,"active");
  save(ticket,{ id,pid:process.pid });
  try {
    for (;;) {
      if (tickets(dir)[0] === name) {
        let owns = false;
        try { fs.linkSync(ticket,active); owns = true; }
        catch (e) { if (e.code !== "EEXIST") throw e; }
        if (owns) {
          try { return work(Date.now()-start); }
          finally { fs.unlinkSync(active); }
        }
        const old = load(active);
        if (old && !alive(old.pid)) {
          // Only one contender may recover this specific dead owner.
          const guard = path.join(dir,"recover-"+old.id);
          try {
            fs.linkSync(ticket,guard);
            if (load(active)?.id === old.id) fs.unlinkSync(active);
          } catch (e) { if (e.code !== "EEXIST" && e.code !== "ENOENT") throw e; }
        }
      }
      if (Date.now()-start >= waitMs) throw fault("Queue timeout before dispatch", 16);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);
    }
  } finally { fs.rmSync(ticket,{force:true}); }
}

export function fingerprint(project, inputs) {
  return hash(inputs.map(name => {
    const file = fs.realpathSync(path.resolve(project,name));
    const rel = path.relative(project,file);
    if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(".."+path.sep) ||
        /[\r\n]/.test(rel) || rel.split(path.sep).some(part => /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|.*\.(pem|pfx|key)|credentials(?:\..*)?)$/i.test(part)) ||
        !fs.statSync(file).isFile()) throw fault("Cache inputs must be non-secret files inside the project");
    return [rel,createHash("sha256").update(fs.readFileSync(file)).digest("hex")];
  }));
}

export function prepare(options, config, text) {
  const model = options.model ?? config.model ?? "GPT-6.2 Astra";
  const effort = options.effort ?? "ultra";
  validateSpec(model,effort);
  const project = fs.realpathSync(options.project);
  if (!fs.statSync(project).isDirectory() || /[\r\n]/.test(project)) throw fault("Invalid project");
  const batch = options.cmd !== "ask";
  const jobs = parseJobs(text,batch);
  const inputs = options.inputs || [];
  if (options.cache && !inputs.length && !options.noFiles) throw fault("Specify --input for each reviewed file or use --no-files");
  if (!Array.isArray(inputs) || inputs.some(x=>typeof x !== "string" || !x)) throw fault("Invalid input file");
  if (options.noFiles && inputs.length) throw fault("Cannot use --input with --no-files");
  const digest = fingerprint(project,inputs);
  const stopAt = Math.max(config.stopAt ?? 0, options.stopAt ?? 0);
  for (const n of [config.stopAt ?? 0, options.stopAt ?? 0]) {
    if (!Number.isFinite(n) || n < 0 || n > 100) throw fault("Invalid weekly stop percentage");
  }
  const ttl = options.ttl ?? 3600;
  if (!Number.isInteger(ttl) || ttl<1 || ttl>86400) throw fault("Cache TTL must be 1–86400 seconds");
  const scope = hash([VERSION,project,!!options.noFiles,model,effort,batch,digest]);
  const specs = jobs.map(j => ({ id:j.id, key:hash([scope,j.prompt]) }));
  if (new Set(specs.map(j=>j.key)).size !== jobs.length) throw fault("Duplicate prompts in one batch");
  return { model,effort,project,batch,jobs,specs,inputs,scope,stopAt,digest,ttl,
    cache:!!options.cache, noFiles:!!options.noFiles, signature:hash(specs) };
}

function measure(io) {
  try {
    const n = io.remaining();
    return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
  } catch { return null; }
}

function parseResult(reply, plan) {
  if (!reply.done || !reply.marked || !reply.text) throw fault("Unconfirmed reply. Use read " + plan.id + " before any resend",3);
  try { return decode(reply.text,plan); }
  catch { throw fault("Ambiguous batch. Inspect the original and use read " + plan.id,3); }
}

export function runReview(opts, config, text, io) {
  const account = path.join(io.root,hash([config.profileId,config.dotUrl]));
  const meta = path.join(account,"requests"), pending = path.join(account,"pending");
  const cacheDir = path.join(account,"cache");
  for (const dir of [meta,pending,cacheDir]) mkdir(dir);
  const requestFile = id => {
    if (!/^r[0-9a-z]+$/.test(id || "")) throw fault("Expected a request id");
    return path.join(meta,id+".json");
  };
  const marker = j => path.join(pending,j.key+".json");
  const completed = j => path.join(pending,j.key+".completed");
  const cacheFile = j => path.join(cacheDir,j.key+".json");
  const started = Date.now();
  let event = { at:new Date().toISOString(), version:VERSION, cmd:opts.cmd,
    sends:0,cacheHits:0,before:null,after:null,state:"error" };
  try {
    return withTurn(account,opts.priority ?? "normal",(opts.timeoutMin ?? 30)*60000,wait => {
      event.waitMs = wait;
      if (opts.cmd === "read") {
        const rec = load(requestFile(opts.id));
        event.id = opts.id;
        const reply = io.read(opts.id);
        if (!rec) {
          if (!reply.done || !reply.marked) throw fault("No complete, isolated reply",3);
          event.state="legacy-read";
          return { id:opts.id,legacy:true,text:reply.text,images:reply.images };
        }
        const rows = parseResult(reply,rec);
        return settle(rec,rows,[],null,reply.images);
      }

      const spec = prepare(opts,config,text);
      Object.assign(event,{ project:hash(spec.project),model:spec.model,effort:spec.effort,
        jobs:spec.jobs.length,stopAt:spec.stopAt });
      let selected = spec.specs;
      if (opts.cmd === "retry") {
        const prev = load(requestFile(opts.id));
        if (!prev?.batch || prev.signature !== spec.signature || !prev.outcomes ||
            !prev.outcomes.some(r=>r.status==="failed")) throw fault("Use the original batch, project, inputs and model. Only confirmed failed items can retry");
        if (prev.retryId) throw fault("Retry already dispatched. Use read "+prev.retryId,16);
        selected = selected.filter(j => prev.outcomes.some(r=>r.id===j.id && r.status==="failed"));
      }
      const cached = [], todo = [];
      for (const j of selected) {
        const prior = load(marker(j));
        if (prior) throw fault("Unresolved request. Use read "+prior.id,16);
        const hit = spec.cache && opts.cmd!=="retry" && load(cacheFile(j));
        const age = hit && Date.now()-hit.created;
        if (hit && hit.key===j.key && age>=0 && age < Math.min(hit.ttl,spec.ttl)*1000 &&
            hit.row?.status==="ok" && hit.row.spec==="reported") {
          cached.push({...hit.row,id:j.id,cached:true,source:hit.source});
        } else {
          if (hit) fs.rmSync(cacheFile(j),{force:true});
          const recent = load(completed(j));
          if (recent && recent.at >= started) throw fault("Duplicate queued request. Use read "+recent.id,16);
          todo.push(j);
        }
      }
      event.cacheHits = cached.length;
      if (!todo.length) {
        event.state="cached";
        event.items=cached.map(({id,status,spec,source})=>({id,status,spec,source,cached:true}));
        return { id:null,batch:spec.batch,rows:cached,cached:cached.length,images:[] };
      }
      const id = requestId();
      const rec = { id, batch:spec.batch,model:spec.model,effort:spec.effort,signature:spec.signature,
        project:event.project, jobs:todo, created:Date.now() };
      const jobs = spec.jobs.filter(j=>todo.some(t=>t.id===j.id));
      const listed = spec.inputs.map(p=>path.relative(spec.project,fs.realpathSync(path.resolve(spec.project,p))));
      const where = spec.noFiles ? null : io.location(spec.project) +
        (listed.length ? ". Limit review to these relative paths: "+JSON.stringify(listed)+". No web lookup" : "");
      const message = makeMessage({ ...rec, jobs, where });
      event.before = measure(io);
      if (event.before===null || event.before<=spec.stopAt) {
        event.state="stopped";
        throw fault(event.before===null ? "Weekly allowance unreadable. No request sent" :
          "Weekly remaining "+event.before+"% <= "+spec.stopAt+"%. No request sent",17);
      }
      if (fingerprint(spec.project,spec.inputs)!==spec.digest) throw fault("Inputs changed while queued");
      save(requestFile(id),rec);
      for (const j of todo) save(marker(j),{id});
      if (opts.cmd==="retry") {
        const f = requestFile(opts.id);
        save(f,{...load(f),retryId:id});
      }
      event.id=id;
      event.state="uncertain";
      event.attempts=1;
      let reply;
      try {
        reply=io.dispatch(id,message);
        event.sends=1;
      } catch (err) {
        if (err.notSent) {
          event.state="not-sent";
          for (const j of todo) fs.rmSync(marker(j),{force:true});
          if (opts.cmd==="retry") {
            const f = requestFile(opts.id);
            save(f,{...load(f),retryId:null});
          }
          throw err;
        }
        throw fault("Delivery uncertain. Use read "+id+" without resending",3);
      } finally { event.after=measure(io); }
      const rows = parseResult(reply,rec);
      return settle(rec,rows,cached,spec,reply.images);
    });
  } finally {
    event.elapsedMs = Date.now()-started;
    fs.appendFileSync(path.join(account,"usage.jsonl"),JSON.stringify(event)+"\n",{mode:0o600});
  }

  function settle(rec,rows,cached,spec,images=[]) {
    const outcomes = rows.map(({id,status,spec,reason})=>({id,status,spec,reason}));
    const combined = [...cached,...rows];
    event.model=rec.model;
    event.effort=rec.effort;
    event.state = rows.every(r=>r.status==="ok") ? "complete" : "partial";
    event.project=rec.project;
    event.items=combined.map(({id,status,spec,reason,cached})=>({id,status,spec,reason,cached:!!cached}));
    event.images=images.length;
    save(requestFile(rec.id),{...rec,outcomes});
    for (const j of rec.jobs) {
      if (load(marker(j))?.id===rec.id) {
        save(completed(j),{id:rec.id,at:Date.now()});
        fs.rmSync(marker(j),{force:true});
      }
    }
    let safeToCache=false;
    if (spec?.cache && !images.length) {
      try { safeToCache=fingerprint(spec.project,spec.inputs)===spec.digest; }
      catch { event.cacheSkipped="input-unavailable"; }
    }
    if (safeToCache) {
      for (const j of rec.jobs) {
        const row = rows.find(r=>r.id===j.id);
        if (row?.status==="ok" && row.spec==="reported") save(cacheFile(j),{
          key:j.key, source:rec.id, created:Date.now(), ttl:spec.ttl, row });
      }
    }
    if (spec) combined.sort((a,b)=>spec.jobs.findIndex(j=>j.id===a.id)-spec.jobs.findIndex(j=>j.id===b.id));
    return { id:rec.id,batch:rec.batch,rows:combined,cached:cached.length,images };
  }
}
