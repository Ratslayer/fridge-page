import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, exportPKCS8, exportJWK, SignJWT } from "jose";
import worker, { enqueue, processNext, interpret } from "./index.mjs";
import { Store, name, create, str } from "./firestore.mjs";

test("health checks access to the household database using the worker identity", async(t)=>{
  const send = () => assert.fail("unexpected enqueue");
  const {privateKey} = await generateKeyPair("RS256",{extractable:true});
  const account = {project_id:"fridge-517018",client_email:"test@invalid",private_key:await exportPKCS8(privateKey)};
  const env = {UPDATES:{send},FRIDGE_OPENAI_API_KEY:"test",FRIDGE_FIRESTORE_ACCOUNT:JSON.stringify(account)};
  assert.equal((await worker.fetch(new Request("https://worker/health"),{})).status,503);
  for (const invalid of ["invalid-json", JSON.stringify({...account,project_id:""}), JSON.stringify({project_id:account.project_id})]) {
    const config = {...env,FRIDGE_FIRESTORE_ACCOUNT:invalid};
    const health = await worker.fetch(new Request("https://worker/health"),config);
    assert.equal(health.status,503);
    assert.equal((await health.json()).ready,false);
    assert.equal((await worker.fetch(new Request("https://worker/updates",{method:"POST"}),config)).status,503);
  }
  let denied = true;
  let reads = 0;
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    if (url === "https://oauth2.googleapis.com/token") return Response.json({access_token:"test-access",expires_in:3600});
    assert.equal(new URL(url).pathname,"/v1/projects/fridge-517018/databases/(default)/documents/households/family/voicePending");
    assert.equal(options.method,"GET");
    reads++;
    return denied ? Response.json({error:{status:"PERMISSION_DENIED"}},{status:403}) : Response.json({});
  });
  const healthRequest = new Request("https://worker/health");
  assert.equal((await worker.fetch(healthRequest,env)).status,503);
  assert.equal((await (await worker.fetch(healthRequest,env)).json()).reason,"firestore_permission_denied");
  assert.equal(reads,1);
  denied = false;
  const now = Date.now();
  t.mock.method(Date,"now",()=>now+16000);
  assert.deepEqual(await (await worker.fetch(healthRequest,env)).json(),{service:"fridge-worker",ready:true});
  assert.equal(reads,2);
  assert.equal((await worker.fetch(new Request("https://worker/updates",{method:"POST"}),env)).status,401);
});

test("specified undo uses the most recent active journal change",async()=>{
  const first = {id:"a",time:1,changes:[{name:"milk"}]};
  const history = [first,{id:"b",time:2,changes:[],notice:"No changes."}];
  assert.deepEqual(await interpret({},"undo last change","2026-12-07",history),{changes:[],reverts:"a"});
});

const host = process.env.FIRESTORE_EMULATOR_HOST;
test("household admission, crash recovery, ordering, atomic commits and retries",{skip:!host},async(t)=>{
  if (!/^127\.0\.0\.1:[0-9]+$/.test(host)) throw Error("Use a local emulator");
  const realFetch=globalThis.fetch;
  const project="fridge-517018";
  const proxy = "http://"+host;
  const flush = await realFetch(proxy+"/emulator/v1/projects/"+project+"/databases/(default)/documents",{method:"DELETE"});
  assert.ok(flush.ok);
  const {privateKey,publicKey}=await generateKeyPair("RS256",{extractable:true});
  const jwk={...await exportJWK(publicKey),kid:"fixture",alg:"RS256"};
  let modelCalls=0, failed=false;
  t.mock.method(globalThis,"fetch",async(input,opts={})=>{
    const url=String(input);
    if(url.includes("service_accounts/v1/jwk/")) return Response.json({keys:[jwk]});
    if(url==="https://oauth2.googleapis.com/token") return Response.json({access_token:"test-access",expires_in:3600});
    if(url.startsWith("https://firestore.googleapis.com/")) {
      return realFetch(url.replace("https://firestore.googleapis.com",proxy),{...opts,headers:{...opts.headers,Authorization:"Bearer owner"}});
    }
    if(url==="https://api.openai.com/v1/responses"){
      modelCalls++;
      if(failed) return new Response(null,{status:503});
      assert.match(JSON.parse(opts.body).input,/JSON/);
      const {update,inventory}=JSON.parse(JSON.parse(opts.body).input);
      if(update==="correct") assert.equal(inventory[0].name,"Молоко");
      const changes=[{section:"fridge",name:"Молоко",detail:"1 л",action:update==="correct"?"remove":"set"}];
      return Response.json({output:[{content:[{type:"output_text",text:JSON.stringify({changes})}]}]});
    }
    throw Error("Unexpected external request "+url);
  });
  const queued=[];
  const env={FRIDGE_OPENAI_API_KEY:"mock",FRIDGE_FIRESTORE_ACCOUNT:JSON.stringify({
    project_id:"fridge-517018",client_email:"test@invalid",private_key:await exportPKCS8(privateKey)
  }),UPDATES:{send:async msg=>queued.push(msg)}};
  const store=new Store(env.FRIDGE_FIRESTORE_ACCOUNT);
  assert.equal((await worker.fetch(new Request("https://worker/health"),env)).status,200);
  const email="family@example.test";
  const signFor=audience=>new SignJWT({email,email_verified:true,firebase:{sign_in_provider:"google.com"}}).setProtectedHeader({alg:"RS256",kid:"fixture"})
    .setSubject("test-user").setIssuedAt().setExpirationTime("1h").setAudience(audience).setIssuer("https://securetoken.google.com/"+audience).sign(privateKey);
  const token=await signFor(project);
  const oldToken=await signFor("ai-pages-family-fridge");
  assert.equal((await worker.fetch(new Request("https://worker/updates",{method:"POST",headers:{Authorization:"Bearer "+oldToken}}),env)).status,401);
  const job = text=>({id:crypto.randomUUID(),day:"2026-12-07",text});
  const post=job=>worker.fetch(new Request("https://worker/updates",{method:"POST",headers:{Authorization:"Bearer "+token},body:JSON.stringify(job)}),env);
  const first=job("add"), second=job("correct");
  assert.equal((await post(first)).status,403);
  await store.commit([create(name("members",email),{enabled:{booleanValue:true}})]);
  assert.equal((await post(first)).status,202);
  assert.equal((await post(first)).status,202);
  assert.equal((await post({...first,text:"different"})).status,409);
  assert.equal((await post(second)).status,202);
  failed=true;
  await assert.rejects(processNext(store,(...args)=>interpret(env,...args)),/503/);
  assert.ok(await store.get("voicePending",first.id));
  failed=false;
  const competing=job("manual");
  await assert.rejects(processNext(store,async()=>{
    await store.commit([create(name("events",competing.id),{event:str(JSON.stringify({id:competing.id,time:1,changes:[]}))})]);
    return {changes:[]};
  }),/Household changed/);
  for (const msg of queued.reverse()) await worker.queue(msg,env);
  const docs = await store.history();
  const events = docs.map(d=>JSON.parse(d.fields.event.stringValue));
  assert.equal(events.find(e=>e.id===first.id).changes[0].action,"set");
  assert.equal(events.find(e=>e.id===second.id).changes[0].action,"remove");
  assert.equal((await (await post(first)).json()).status,"completed");
  assert.equal(modelCalls,3);
  assert.equal(await store.oldest(),undefined);
  const stranded=job("more");
  await assert.rejects(enqueue(store,{send:async()=>{throw Error("unavailable");}},stranded,"test-user"));
  const direct=job("from the phone");
  const fallbackWrite = create(name("voicePending",direct.id),{author:str("test-user"),day:str(direct.day),text:str(direct.text)});
  fallbackWrite.updateTransforms = [{fieldPath:"received",setToServerValue:"REQUEST_TIME"}];
  await store.commit([fallbackWrite]);
  const count=queued.length;
  await worker.scheduled(null,env);
  assert.equal(queued.length,count);
  await worker.scheduled(null,env);
  assert.ok(await store.get("events",stranded.id));
  assert.ok(await store.get("events",direct.id));
  assert.equal((await (await post(direct)).json()).status,"completed");
  assert.equal(await store.oldest(),undefined);
});

import {runPending} from "./index.mjs";
test("restarts and duplicate wakes respect backoff and retain a failed submission",async()=>{
  let calls=0;
  const job={name:"pending/id",updateTime:"v0",fields:{received:str("original"),text:str("keep"),day:str("today")}};
  const store={oldest:async()=>job.fields.received && structuredClone(job),history:async()=>[],
    commit:async([w])=>{
      assert.equal(w.currentDocument.updateTime,job.updateTime);
      for(const key of w.updateMask.fieldPaths) job.fields[key]=w.update.fields[key];
      job.updateTime+="x";
      return {writeResults:[{updateTime:job.updateTime}]};
    }};
  const fail=async()=>{calls++;throw Error("offline")};
  let now=0;
  for(let i=0;i<5;i++){
    await assert.rejects(runPending(store,fail,now),/offline/);
    await runPending(store,fail,now+60000);
    now+=120000*2**i;
  }
  await runPending(store,fail,now);
  await runPending(store,fail,now+3600000);
  assert.equal(calls,5);
  assert.equal(job.fields.heldSince.stringValue,"original");
  assert.equal(job.fields.text.stringValue,"keep");
});
