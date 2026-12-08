"""Verify that household recording uses the native outbox on every tap."""
import os
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

bridge = """
window.calls = [];
window.clips = JSON.parse(localStorage.clips || '[]');
window.uploads = JSON.parse(localStorage.uploads || '[]');
window.recording = false;
window.holdState = true;
window.supported = true;
const state = () => ({recording,clips,stopping:false,error:''});
window.AiPages = {postMessage(raw){
    const q = JSON.parse(raw);
    calls.push(q);
    const reply = (value,error) => setTimeout(() => AiPages.onmessage({
        data:JSON.stringify({id:q.id,value,error})
    }),0);
    const save = () => { localStorage.uploads = JSON.stringify(uploads); };
    switch(q.method) {
    case 'family.session': return reply(true);
    case 'storage.read': return reply(null);
    case 'storage.write': case 'ui.navigation': return reply(true);
    case 'family.sharedSync': return reply({events:[]});
    case 'family.voiceState': return reply(state());
    case 'family.queueState':
        if(!supported) return reply(null,'Unsupported tool action.');
        if(holdState) { window.releaseState = () => { holdState=false; reply({pending:uploads.length}); }; return; }
        return reply({pending:uploads.length});
    case 'family.queueReady': return reply(false);
    case 'family.queueText':
        if(!supported) return reply(null,'Unsupported tool action.');
        uploads.push(q.text); save(); return reply({pending:uploads.length});
    case 'family.voiceStart':
        if(q.cloud !== true) throw Error('Started a legacy recording');
        recording=true; return reply(state());
    case 'family.voiceStop':
        recording=false; uploads.push('voice'); save(); reply(state());
        return setTimeout(()=>dispatchEvent(new Event('fridge-voice')),10);
    case 'family.voiceTranscribe': return reply('молоко');
    case 'family.voiceAcknowledge':
        clips=clips.filter(c=>c!==q.clip); localStorage.clips=JSON.stringify(clips); return reply(true);
    case 'photos.pick': return reply(true);
    case 'ai.run': return reply(q.image ? '[{"section":"fridge","action":"set","name":"Eggs","detail":""}]' : 'answer');
    }
    return reply(null,'Unsupported tool action.');
}};
"""


def serve(route):
    path = urlparse(route.request.url).path.strip("/") or "index.html"
    route.fulfill(path=Path(__file__).resolve().parents[1] / path)


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH"), args=["--no-sandbox"])
    errors = []

    def open_page(setup=""):
        page = browser.new_page(viewport={"width": 360, "height": 580})
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.add_init_script(bridge + setup)
        page.route("https://fridge.test/**", serve)
        page.goto("https://fridge.test/")
        return page

    # A saved clip from an older page and a pending native upload coexist.
    page = open_page("clips=['old']; uploads=['already queued'];")
    mic = page.locator("#voice")
    page.wait_for_function("typeof releaseState === 'function'")
    expect(mic).to_be_disabled()
    assert page.evaluate("calls.every(q => !['family.voiceTranscribe','ai.run'].includes(q.method))")
    page.evaluate("releaseState()")
    expect(mic).to_be_enabled()
    page.wait_for_function("calls.some(q=>q.method==='family.queueReady')")
    page.locator("#draft").fill("my draft")
    for calendar in (False, True):
        if calendar:
            page.locator("#openCalendar").click()
            page.locator("[data-mode=month]").click()
            expect(mic).to_be_in_viewport()
        mic.click()
        expect(mic).to_have_text("Stop and send")
        mic.click()
        expect(mic).to_have_text("Record update")
    assert page.evaluate("uploads") == ["already queued", "voice", "voice"]
    assert page.evaluate("calls.every(q => !['family.voiceTranscribe','ai.run'].includes(q.method))")
    page.locator("#closeCalendar").click()

    # The user can recover old audio, even when signed out of ChatGPT.
    expect(page.locator("#draft")).to_have_value("my draft")
    page.locator("#copyClip").click()
    expect(page.locator("#draft")).to_have_value("my draft\nмолоко")
    page.locator("#done").click()
    expect(page.locator("#draft")).to_have_value("")
    assert page.evaluate("uploads.at(-1)") == "my draft\nмолоко"
    assert page.evaluate("clips") == ["old"]
    page.locator("#discardClip").click()
    expect(page.locator("#savedRecording")).to_be_hidden()
    assert page.evaluate("calls.every(q=>q.method!=='ai.run')")

    # Unrelated explicit Ask and photo actions retain their existing route.
    page.locator("#draft").fill("What is in the fridge?")
    page.locator("#ask").click()
    expect(page.locator("#status")).to_have_text("answer")
    page.locator("#photo").click()
    page.locator("#done").click()
    expect(page.locator("#rows")).to_contain_text("Eggs")

    unavailable = open_page("supported=false; holdState=false;")
    expect(unavailable.locator("#voice")).to_be_visible()
    expect(unavailable.locator("#voice")).to_be_disabled()
    expect(unavailable.locator("#voiceStatus")).to_contain_text("queue unavailable")
    unavailable.locator("#draft").fill("keep this")
    unavailable.locator("#done").click()
    expect(unavailable.locator("#draft")).to_have_value("keep this")
    assert unavailable.evaluate("calls.every(q=>q.method!=='ai.run')")
    unavailable.evaluate("supported=true; dispatchEvent(new Event('online'))")
    expect(unavailable.locator("#voice")).to_be_enabled()
    assert not errors, errors
    print("PASS: queue-only recording, queue delays and failures, navigation, saved clips, text, Ask and photos")
