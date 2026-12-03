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

test("a new phone sees a migrated calendar entry, and retries preserve both phones' updates", () => {
    const fs = require("node:fs"), vm = require("node:vm");
    let stored;
    const file = {
        getBlob: () => ({getDataAsString: () => stored}),
        setContent: value => { stored = value; }
    };
    const folder = {
        getFilesByName: () => ({hasNext: () => stored !== undefined, next: () => file}),
        createFile: (_, value) => { stored = value; }
    };
    const runtime = vm.createContext({
        DriveApp: {getFolderById: () => folder},
        Utilities: {newBlob: value => ({getBytes: () => Buffer.from(value)})},
        LockService: {getScriptLock: () => ({waitLock() {}, hasLock: () => true, releaseLock() {}})},
        ContentService: {MimeType: {JSON: "json"}, createTextOutput: body => ({setMimeType: () => JSON.parse(body)})}
    });
    vm.runInContext(fs.readFileSync(__dirname + "/sync/Code.gs", "utf8"), runtime);
    const sync = events => runtime.doPost({postData: {contents: JSON.stringify({events})}});
    const entry = (id, section) => ({id: require("node:crypto").randomUUID(), time:id, changes:[{section, name:"Test", detail:"", action:"set"}]});
    const calendar = entry(1,"calendar"), fridge = entry(2,"fridge");
    assert.deepEqual(sync([calendar]).events, [calendar]);
    assert.deepEqual(sync([]).events, [calendar]);
    assert.deepEqual(sync([fridge]).events, [calendar, fridge]);
    assert.deepEqual(sync([calendar]).events, [calendar, fridge]);
    assert.ok(sync([{id:"invalid"}]).error);
    assert.deepEqual(sync([]).events, [calendar, fridge]);
});
