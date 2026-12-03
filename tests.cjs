const test=require("node:test"),assert=require("node:assert/strict");
const {operation,dashboard}=require("./app.js");
const op=(name,action)=>operation({name,action,section:"fridge",detail:""});
test("late corrections and another writer survive replay",()=>{
 const events=[{time:2,id:"x",changes:[op("Eggs","set")]},{time:1,id:"a",changes:[op("Milk","remove"),op("milk","set")]}];
 assert.deepEqual(dashboard([...events,events[0]]).map(x=>x.name),["milk","Eggs"]);
});
test("reject invalid AI operation",()=>assert.throws(()=>op("milk","buy")));
