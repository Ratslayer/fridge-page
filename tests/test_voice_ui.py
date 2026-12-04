"""Browser regression test for clip ordering, recovery and navigation during an update."""

from playwright.sync_api import sync_playwright, expect
import os
from pathlib import Path
from urllib.parse import urlparse

bridge = """
window.calls=[]; window.waiting=[]; window.holdSync=false; window.heldSync=[]; window.failAck=false;
window.voiceState={recording:false,clips:JSON.parse(localStorage.clips||"[]"),stopping:false,error:""};
const uuid=() => crypto.randomUUID();
window.AiPages = {postMessage(raw){
  const q=JSON.parse(raw);calls.push(q);
  const reply=(value,error)=>setTimeout(()=>AiPages.onmessage({data:JSON.stringify({id:q.id,value,error})}),1);
  switch(q.method){
  case "family.session":return reply(true);
  case "storage.read":return reply(localStorage.state||null);
  case "storage.write": localStorage.state=q.value;return reply(true);
  case "ui.navigation":return reply(true);
  case "family.sharedSync":if(holdSync)return heldSync.push(()=>reply({events:[]}));return reply({events:[]});
  case "family.voiceState":return reply(structuredClone(voiceState));
  case "family.voiceStart":voiceState.recording=true;return reply(structuredClone(voiceState));
  case "family.voiceStop":
    voiceState.stopping=true; reply(structuredClone(voiceState));
    setTimeout(()=>{voiceState.recording=false;voiceState.stopping=false;voiceState.clips.push(Date.now()+"_"+uuid()+"_auto");localStorage.clips=JSON.stringify(voiceState.clips);dispatchEvent(new Event('fridge-voice'));},12);return;
  case "family.voiceTranscribe":return reply("clip "+q.clip);
  case "ai.run":return waiting.push(reply);
  case "family.voiceAcknowledge":
    if(failAck) return reply(null,"Could not remove clip");
    voiceState.clips=voiceState.clips.filter(c=>c!==q.clip); localStorage.clips=JSON.stringify(voiceState.clips); return reply(true);
  }
  return reply(null,"Unsupported tool action");
}};
"""


def response(page, action):
    page.evaluate(
        "(action) => waiting.shift()(JSON.stringify([{section:'fridge',name:'Milk',detail:'',action}]))",
        action,
    )


with sync_playwright() as pw:
    browser = pw.chromium.launch(
        executable_path=os.environ.get("CHROMIUM_PATH"), args=["--no-sandbox"]
    )
    page = browser.new_page(viewport={"width": 360, "height": 580})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.add_init_script(bridge)

    def serve(route):
        path = urlparse(route.request.url).path.strip("/") or "index.html"
        route.fulfill(path=Path(__file__).resolve().parents[1] / path)

    page.route("https://fridge.test/**", serve)
    page.goto("https://fridge.test/")
    mic = page.locator("#voice")

    def record():
        expect(mic).to_be_enabled()
        mic.click()
        expect(mic).to_have_text("Stop and send")
        mic.click()
        expect(mic).to_have_text("Record update")
        expect(mic).to_be_enabled()

    expect(mic).to_be_visible()
    record()
    page.wait_for_function("waiting.length===1")
    page.locator("#draft").fill("keep my draft")
    page.locator("#openCalendar").click()
    page.locator("[data-mode=month]").click()
    page.locator("#next").click()
    page.evaluate("window.scrollTo(0,document.documentElement.scrollHeight)")
    expect(mic).to_be_in_viewport()
    record()
    expect(page.locator("#voiceStatus")).to_have_text("2 updates pending")
    assert (
        page.evaluate("calls.filter(q=>q.method==='family.voiceTranscribe').length")
        == 1
    )
    page.evaluate("window.holdSync=true")
    response(page, "remove")
    page.wait_for_function("waiting.length===1 && heldSync.length>0")
    page.locator("#closeCalendar").click()
    expect(page.locator("#draft")).to_have_value("keep my draft")
    response(page, "set")
    page.wait_for_function(
        "JSON.parse(localStorage.state).own.length===2 && !voiceState.clips.length"
    )
    assert page.evaluate(
        "JSON.parse(localStorage.state).own.map(e=>e.changes[0].action)"
    ) == ["remove", "set"]
    expect(page.locator("#rows")).to_contain_text("Milk")
    page.evaluate("holdSync=false; heldSync.splice(0).forEach(f=>f())")
    record()
    page.wait_for_function("waiting.length===1")
    page.evaluate("waiting.shift()(null,'Connection failed')")
    expect(page.locator("#voiceRetry")).to_be_visible()
    page.reload()
    page.wait_for_function("waiting.length===1")
    page.evaluate("failAck=true")
    response(page, "remove")
    expect(page.locator("#voiceRetry")).to_be_visible()
    assert page.evaluate("JSON.parse(localStorage.state).own.length") == 3
    page.reload()
    page.wait_for_function("JSON.parse(localStorage.clips).length===0")
    assert page.evaluate("calls.filter(q=>q.method==='ai.run').length") == 0
    assert page.evaluate("JSON.parse(localStorage.state).own.length") == 3
    record()
    page.wait_for_function("waiting.length===1")
    page.evaluate("waiting.shift()(null,'Connection failed')")
    page.locator("#voiceRetry").click()
    page.wait_for_function("waiting.length===1")
    response(page, "set")
    page.wait_for_function("!voiceState.clips.length")
    assert not errors, errors
    print(
        "PASS: fixed mic, two queued recordings, calendar, draft preserved, delayed sync, ordered commits, retry, reopen and deduplication"
    )
