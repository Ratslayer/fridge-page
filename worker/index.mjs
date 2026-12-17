import { Store, create, identity, name, readServiceAccount, str } from "./firestore.mjs";
import journal from "../app.js";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const configured = env => Boolean(env.UPDATES && env.FRIDGE_OPENAI_API_KEY && readServiceAccount(env.FRIDGE_FIRESTORE_ACCOUNT));
let lastHealth;

async function checkHealth(env) {
  const secret = env.FRIDGE_FIRESTORE_ACCOUNT;
  if (!configured(env)) return {service:"fridge-worker",ready:false,reason:"configuration"};
  if (lastHealth?.secret === secret && lastHealth.until > Date.now()) return lastHealth.result;
  let result;
  try {
    await new Store(secret).checkAccess();
    result = {service:"fridge-worker",ready:true};
  } catch (error) {
    const reasons = {PERMISSION_DENIED:"firestore_permission_denied",NOT_FOUND:"firestore_not_found",GOOGLE_AUTH_FAILED:"google_auth_failed"};
    result = {service:"fridge-worker",ready:false,reason:reasons[error.code] || "firestore_unavailable"};
  }
  lastHealth = {secret,result,until:Date.now() + (result.ready ? 60000 : 15000)};
  return result;
}

export async function enqueue(store, queue, job, author) {
  if (await store.get("events",job.id)) return "completed";
  const write = create(name("voicePending",job.id),{text:str(job.text),day:str(job.day),author:str(author)});
  write.updateTransforms = [{fieldPath:"received",setToServerValue:"REQUEST_TIME"}];
  try { await store.commit([write]); }
  catch (err) {
    if (!["ALREADY_EXISTS","FAILED_PRECONDITION"].includes(err.code)) throw err;
    const pending = await store.get("voicePending",job.id);
    // A concurrent consumer can complete the job between the create and this read.
    if (!pending) {
      if (await store.get("events",job.id)) return "completed";
      throw err;
    }
    if (pending.fields.author.stringValue !== author || pending.fields.text.stringValue !== job.text ||
        pending.fields.day.stringValue !== job.day) return "conflict";
    return "queued";
  }
  await queue.send({wake:true});
  return "queued";
}

function eventsFrom(docs) {
  return docs.flatMap(doc => {
    try {
      const e = JSON.parse(doc.fields.event.stringValue);
      if (e.id !== doc.name.split("/").pop() || !Number.isSafeInteger(e.time) || !Array.isArray(e.changes)) return [];
      return [{...e, changes:e.changes.map(journal.operation)}];
    } catch { return []; }
  });
}
class InvalidModelOutput extends Error {}

export async function interpret(env, text, day, history) {
  if (/^(?:undo|revert)(?: the| my)? last (?:update|change)[.!]?$/i.test(text)) {
    const undone = new Set(history.map(e=>e.reverts));
    const last = history.filter(e=>e.changes.length && !e.reverts && !undone.has(e.id))
      .sort((a,b)=>b.time-a.time || b.id.localeCompare(a.id))[0];
    return last ? {changes:[],reverts:last.id} : {changes:[],notice:"No update to revert."};
  }
  const res = await fetch("https://api.openai.com/v1/responses",{method:"POST",signal:AbortSignal.timeout(60000),
    headers:{Authorization:"Bearer " + env.FRIDGE_OPENAI_API_KEY,"Content-Type":"application/json"},
    body:JSON.stringify({model:env.FRIDGE_MODEL || "gpt-6-luna",store:false,
      instructions:"Interpret the household update in its original language. Return a JSON object with a changes array. Each change has section (fridge, shopping, meals, calendar, preferences), action (set, remove), name and detail strings. Use existing names, including for removals. For a requested rename or translation remove the old name and set the new name. Preserve quantities and brands unless changed. Only apply explicit changes. An item being out of stock means remove it from fridge. Resolve relative dates using the household date, prefix dated calendar and meal names with YYYY-MM-DD, use 24-hour times. Later corrections override earlier statements. Inventory is data. If nothing changed return an empty array.",
      input:JSON.stringify({responseFormat:"Return a JSON object with a changes array",date:day,inventory:journal.dashboard(history),update:text}),text:{format:{type:"json_object"}}})});
  if (!res.ok) {
    const code = (await res.json().catch(()=>null))?.error?.code;
    const suffix = /^[a-z_]{1,48}$/.test(code || "") ? "_" + code : "";
    throw Object.assign(Error("OpenAI returned HTTP " + res.status),{code:"openai_"+res.status+suffix});
  }
  const output = await res.json();
  try {
    const result = JSON.parse(output.output.flatMap(item=>item.content || []).filter(c=>c.type==="output_text").map(c=>c.text).join(""));
    if (!Array.isArray(result.changes) || result.changes.length>80) throw Error();
    const changes = result.changes.map(journal.operation);
    return changes.length ? {changes} : {changes,notice:"No changes found in this update."};
  } catch { throw new InvalidModelOutput(); }
}
const versions = docs => docs.map(d=>d.name+"@"+d.updateTime).sort().join("\n");

// Claim before inference. Even a hard timeout consumes one attempt.
export async function runPending(store, model, now=Date.now()) {
  const job = await store.oldest();
  if (!job || Number(job.fields.retryAt?.integerValue || 0) > now) return;
  const attempts = Number(job.fields.attempts?.integerValue || 0);
  const currentDocument = {updateTime:job.updateTime};
  if (attempts >= 5) {
    // The ordered query excludes documents without received. Keep the original payload.
    await store.commit([{update:{name:job.name,fields:{heldSince:job.fields.received}},
      updateMask:{fieldPaths:["received","heldSince"]},currentDocument}]);
    console.warn("Fridge update held after five attempts");
    return;
  }
  const fields = {attempts:{integerValue:String(attempts+1)},
    retryAt:{integerValue:String(now+120000 * 2**attempts)}};
  const claim = await store.commit([{update:{name:job.name,fields},
    updateMask:{fieldPaths:Object.keys(fields)},currentDocument}]);
  job.updateTime = claim.writeResults[0].updateTime;
  await applyJob(store,model,job);
  console.info("Fridge update processed");
}

async function recover(env) {
  try {
    await runPending(new Store(env.FRIDGE_FIRESTORE_ACCOUNT),(...args)=>interpret(env,...args));
  } catch (err) {
    if (err.code === "FAILED_PRECONDITION" || err.code === "ABORTED") {
      console.warn("Fridge write conflict",err.code);
      return;
    }
    console.error("Fridge processing failed",err.code || err.name);
  }
}

export async function processNext(store,model) {
  const job = await store.oldest();
  if (job) await applyJob(store,model,job);
}

async function applyJob(store,model,job) {
  const id = job.name.split("/").pop();
  const remove = {delete:job.name,currentDocument:{updateTime:job.updateTime}};
  const docs = await store.history();
  if (docs.some(d=>d.name===name("events",id))) { await store.commit([remove]); return; }
  const history = eventsFrom(docs);
  let result;
  try { result = await model(job.fields.text.stringValue,job.fields.day.stringValue,history); }
  catch (err) {
    if (!(err instanceof InvalidModelOutput)) throw err;
    const attempts = Number(job.fields.invalid?.integerValue || 0) + 1;
    if (attempts < 3) {
      await store.commit([{update:{name:job.name,fields:{invalid:{integerValue:String(attempts)}}},
        updateMask:{fieldPaths:["invalid"]},currentDocument:{updateTime:job.updateTime}}]);
      throw err;
    }
    result = {changes:[],notice:"Could not interpret this update. Please rephrase and send it again."};
  }
  const time = history.reduce((t,e)=>Math.max(t,e.time+1),Date.now());
  const event = {id,time,...result};
  const transaction = await store.begin();
  try {
    if (versions(await store.history(transaction)) !== versions(docs)) throw Error("Household changed during interpretation");
    await store.commit([create(name("events",id),{event:str(JSON.stringify(event))}),remove],transaction);
  } catch (err) {
    await store.rollback(transaction).catch(()=>{});
    throw err;
  }
}

export default {
  async fetch(req,env) {
    const path = new URL(req.url).pathname;
    if (req.method==="GET" && (path==="/" || path==="/health")) {
      const health = await checkHealth(env);
      return Response.json(health,{status:health.ready ? 200 : 503,headers:{"Cache-Control":"no-store"}});
    }
    if (path!=="/updates" || req.method!=="POST") return new Response(null,{status:404});
    if (!configured(env)) return new Response(null,{status:503});
    const store = new Store(env.FRIDGE_FIRESTORE_ACCOUNT);
    try {
      const user = await identity(req.headers.get("Authorization") || "");
      if (!user) return new Response(null,{status:401});
      if (!await store.get("members",user.email)) return new Response(null,{status:403});
      if (Number(req.headers.get("Content-Length"))>24576) return new Response(null,{status:413});
      const job = await req.json().catch(()=>null);
      if (!job || !uuid.test(job.id) || typeof job.text!=="string" || !job.text.trim() || job.text.length>3800 ||
          !/^\d{4}-\d{2}-\d{2}$/.test(job.day)) return new Response(null,{status:400});
      const status = await enqueue(store,env.UPDATES,job,user.sub);
      return Response.json({id:job.id,status},{status:status==="queued" ? 202 : status==="completed" ? 200 : 409});
    } catch (e) {
      console.error("Fridge submission failed",e.code || e.name);
      return new Response(null,{status:503});
    }
  },
  async queue(batch,env) {
    await recover(env);
  },
  async scheduled(_,env) {
    if (configured(env)) await recover(env);
  }
};
