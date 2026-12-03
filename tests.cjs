const test=require("node:test"),assert=require("node:assert/strict");
const {operation,dashboard}=require("./app.js");
const op=(name,action)=>operation({name,action,section:"fridge",detail:""});
test("late corrections and another writer survive replay",()=>{
 const events=[{time:2,id:"x",changes:[op("Eggs","set")]},{time:1,id:"a",changes:[op("Milk","remove"),op("milk","set")]}];
 assert.deepEqual(dashboard([...events,events[0]]).map(x=>x.name),["milk","Eggs"]);
});
test("reject invalid AI operation",()=>assert.throws(()=>op("milk","buy")));
test("reverting a session preserves later edits and restores earlier values",()=>{
 const event=(id,time,changes,reverts)=>({id,time,changes,reverts});
 const a=event("a",1,[op("Milk","set")]);
 const b=event("b",2,[op("Milk","remove"),op("Eggs","set")]);
 const c=event("c",3,[{...op("Eggs","set"),detail:"6"}]);
 const undo=event("undo",4,[],"b");
 assert.deepEqual(dashboard([undo,c,b,a]),[op("Milk","set"),{...op("Eggs","set"),detail:"6"}]);
});
