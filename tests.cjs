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
const {localDay,shiftPeriod,calendarDate}=require("./app.js");
test("calendar navigation handles year boundaries and leap February",()=>{
 const jan31=new Date(2024,0,31,12);
 assert.equal(localDay(shiftPeriod(jan31,"month",1)),"2024-02-29");
 assert.equal(localDay(shiftPeriod(jan31,"week",-5)),"2023-12-27");
 assert.equal(localDay(shiftPeriod(new Date(2026,11,31),"day",1)),"2027-01-01");
});
test("calendar groups dated records and keeps ambiguous or invalid dates undated",()=>{
 assert.equal(calendarDate({name:"2026-12-03 School",detail:"09:00"}),"2026-12-03");
 assert.equal(calendarDate({name:"School",detail:"3.12.2026"}),"2026-12-03");
 for(const detail of ["02/03","2026-02-29","12.13.2026","TBD"])
   assert.equal(calendarDate({name:"School",detail}),"");
});
