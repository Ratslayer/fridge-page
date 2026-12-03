// Deploy as the owner, with access for anyone. Only this household journal is exposed.
const folderId = '1W832hB1A947NyNxtMePYrfEBqw2pmY9Y';
const filename = 'family-fridge-events.json';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validEvent(e) {
  return e && uuid.test(e.id) && Number.isSafeInteger(e.time) && e.time >= 0 &&
    (e.reverts == null || uuid.test(e.reverts)) && Array.isArray(e.changes) &&
    e.changes.length <= 80 && e.changes.every(c => c &&
      ['fridge', 'shopping', 'meals', 'calendar', 'preferences'].includes(c.section) &&
      ['set', 'remove'].includes(c.action) && typeof c.name === 'string' &&
      c.name.trim().length > 0 && c.name.length <= 160 && typeof c.detail === 'string' && c.detail.length <= 300);
}

function doPost(request) {
  const lock = LockService.getScriptLock();
  let response;
  try {
    const events = JSON.parse(request.postData.contents).events;
    if (!Array.isArray(events) || !events.every(validEvent)) throw Error('Invalid household update.');
    lock.waitLock(15000);
    const folder = DriveApp.getFolderById(folderId);
    const files = folder.getFilesByName(filename);
    const file = files.hasNext() ? files.next() : null;
    const existing = file ? JSON.parse(file.getBlob().getDataAsString()) : [];
    const known = new Set(existing.map(e => e.id));
    const count = existing.length;
    for (const event of events) {
      if (!known.has(event.id)) {
        existing.push(event);
        known.add(event.id);
      }
    }
    if (existing.length !== count) {
      const json = JSON.stringify(existing);
      if (Utilities.newBlob(json).getBytes().length > 335000) throw Error('Shared Fridge storage is full.');
      if (file) file.setContent(json);
      else folder.createFile(filename, json, 'application/json');
    }
    response = {events: existing};
  } catch (err) {
    response = {error: String(err.message)};
  } finally {
    if (lock.hasLock()) lock.releaseLock();
  }
  return ContentService.createTextOutput(JSON.stringify(response)).setMimeType(ContentService.MimeType.JSON);
}
