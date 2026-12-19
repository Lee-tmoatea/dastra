// Shared, side-effect free request and reply rules. No browser or filesystem access.
export const VERSION = "v1.0_261219";
export const MODELS = ["GPT-6.2 Astra", "GPT-6.3 Astra"];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
export function validateSpec(model, effort) {
  if (!MODELS.includes(model) || !EFFORTS.includes(effort)) throw Error("Unsupported Astra model or effort");
}

export function parseJobs(text, batch) {
  const raw = batch ? JSON.parse(text.replace(/^\uFEFF/, "")) : [{ id: "review", prompt: text }];
  if (!Array.isArray(raw) || !raw.length || raw.length > 6) throw Error("Expected 1–6 jobs");
  const seen = new Set();
  return raw.map(item => {
    if (!item || typeof item.id !== "string" || !/^[a-z][a-z0-9_-]{0,39}$/.test(item.id) ||
        seen.has(item.id) || Object.keys(item).some(k => !["id", "prompt"].includes(k)) ||
        typeof item.prompt !== "string" || !item.prompt.trim()) throw Error("Invalid or duplicate job. Use unique {id, prompt} objects");
    seen.add(item.id);
    return { id: item.id, prompt: item.prompt.trim() };
  });
}

// Dot is asked to reply in ONE message. Never splice across rows, accept a suffix
// without its opener, or collect attachments from the rest of a shared thread.
// This function is also serialized into the Ego round. Keep it self-contained.
export function selectReply(messages, id, kind = "ASTRA") {
  if (!/^r[0-9a-z]+$/.test(id) || !["ASTRA","DURI"].includes(kind)) throw Error("Invalid reply key");
  const start = kind + "_BEGIN_" + id, end = kind + "_DONE_" + id;
  const empty = { done: false, marked: false, text: "", images: [] };
  const clean = line => line.trim().replace(/^(?:\*\*|__|`)(.+?)(?:\*\*|__|`)$/, "$1");
  for (let i = messages.length - 1; i >= 0; --i) {
    const msg = messages[i];
    if (!msg.dot) continue;
    const lines = msg.text.replace(/\r/g, "").trim().split("\n");
    const tags = lines.map(clean);
    if (!tags.includes(start) && !tags.includes(end)) continue;
    const a = tags.indexOf(start), b = tags.indexOf(end);
    // Only tolerate renderer whitespace and Markdown fences around a reply.
    const noise = line => !line || /^`{3}\w*$/.test(line);
    if (a < 0 || b <= a || !tags.slice(0,a).every(noise) || !tags.slice(b+1).every(noise) ||
        tags.slice(a+1,b).some(line => /^(?:DURI|ASTRA)_(?:BEGIN|DONE)_/.test(line))) return empty;
    const text = lines.slice(a+1,b).join("\n").trim();
    if (!text) return empty;
    return { done: true, marked: true, text, images: msg.imgs || [] };
  }
  return empty;
}

export function makeMessage({ id, model, effort, where, batch, jobs }) {
  validateSpec(model, effort);
  const count = jobs.length;
  const action = batch
    ? "Summon " + count + " independent " + model + " subagent(s) at effort " + effort +
      ", one per job, in parallel. Give each only its own prompt and the common scope. Do not share answers. No fallback model."
    : "Summon one " + model + " subagent at effort " + effort + " and return its result. No fallback model.";
  const scope = where ? "Read only " + where + ". Do not open secrets, .env, credentials or files outside it. Suggest changes only as text."
    : "Use only the job text supplied here. No file, device, browser, web, network or other tool access by workers.";
  const output = batch
    ? 'Between those two lines put ONLY a valid JSON array of objects. Each object must have id, status ("ok" or "error"), model, effort, output (nonempty string), with the exact requested job id. Report model and effort as dispatched, or "unknown" if unavailable. Do not include other fields.'
    : 'Before the closing line report "Model: <name> / effort: <value>" as dispatched, or unknown if unavailable.';
  return [
    "[ASTRA " + id + "] Request from a Claude Code session.",
    action, scope, "Do not modify files or settings, spend, or send anything outside this chat.",
    "Write exactly one reply. Its first line must be ASTRA_BEGIN_" + id + " and its last line ASTRA_DONE_" + id + ". Use plain text for both lines.",
    output,
    "If the entire request fails, put ASTRA_FAIL_" + id + " followed by a space and one cause (approval, computer, model, other) on its own line between those markers. Explain the cause.",
    batch ? JSON.stringify(jobs) : jobs[0].prompt, "[END OF REQUEST " + id + "]",
  ].join("\n");
}

const canon = s => String(s || "").toLowerCase().replace(/[-_ ]/g, "");
function verdict(job, row, plan) {
  const result = { id: job.id, status: "failed", reason: "missing" };
  if (!row) return result;
  const reported = { model: String(row.model || "").slice(0,60), effort: String(row.effort || "").slice(0,20) };
  const match = Object.keys(reported).map(k => {
    const got = canon(reported[k]);
    return !got || got === "unknown" ? "unknown" : got === canon(plan[k]) ? "match" : "mismatch";
  });
  const spec = match.includes("mismatch") ? "mismatch" : match.includes("unknown") ? "unknown" : "reported";
  if (row.status !== "ok" || typeof row.output !== "string" || !row.output.trim()) {
    return { ...result, reason: "job-error", reported, spec, detail: typeof row.output === "string" ? row.output.slice(0,400) : "" };
  }
  if (spec === "mismatch") return { ...result, reason: "model-or-effort", reported, spec };
  return { id: job.id, status: "ok", output: row.output.trim(), reported, spec };
}

export function decode(text, plan) {
  const cause = text.match(new RegExp("^ASTRA_FAIL_" + plan.id + "\\s+(approval|computer|model|other)\\b", "mi"))?.[1]?.toLowerCase()
    || (text.includes("is not supported when using Codex with a ChatGPT account") ? "model" : null);
  if (cause) return plan.jobs.map(j => ({ id:j.id, status:"failed", reason:cause, detail:text.slice(0,500) }));
  if (!plan.batch) {
    const match = text.match(/^Model:\s*([^/\n]+?)\s*\/\s*effort:\s*([^\n]+?)\s*$/im);
    return [verdict(plan.jobs[0], { status:"ok", model:match?.[1], effort:match?.[2], output:text }, plan)];
  }
  const rows = JSON.parse(text.trim().replace(/^`{3}(?:json)?\s*/i, "").replace(/\s*`{3}$/, ""));
  if (!Array.isArray(rows)) throw Error("Expected a result array");
  const byId = new Map();
  for (const row of rows) {
    if (!row || !plan.jobs.some(j => j.id === row.id) || byId.has(row.id)) throw Error("Duplicate or foreign result ID");
    byId.set(row.id,row);
  }
  return plan.jobs.map(j => verdict(j, byId.get(j.id), plan));
}

// Do not mistake a reset countdown, credits, five-hour or another plan's
// percentage for the account's weekly remaining allowance.
export function weeklyRemaining(text) {
  const values = [];
  for (const seg of text.replace(/\r/g,"").split(/주간\s*사용\s*한도|weekly\s+(?:(?:usage|rate)\s+)?limit/ig).slice(1)) {
    const part = seg.slice(0,100).split(/크레딧|credits?|\b5\s*(?:시간|[- ]?hour)\s*(?:사용|한도|limit|usage)|한도|limit|최근 플랜|recent plan/i)[0];
    const m = [...part.matchAll(/(\d+(?:\.\d+)?)\s*%\s*(?:남음|remaining|left)/ig)];
    if (m.length !== 1 || Number(m[0][1]) > 100) return null;
    values.push(Number(m[0][1]));
  }
  return values.length === 1 ? values[0] : null;
}
