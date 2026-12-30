// The Apps Script behind the "TAG Vehicle Trips" sheet. An admin copies it from the Trips tab
// (Set up), where the server fills in the secret, and pastes it into the sheet's Apps Script. It
// saves each trip as one row (columns A-N) and each photo as a file in a private Drive folder.
// Columns O onward are for the daily check and are never touched from here.
const SCRIPT = `// TAG Vehicle Trips -- receives trips from the TAG Academy app.
const SECRET = "__SECRET__";
const HEAD = ["Trip ID", "Status", "Driver", "Vehicle", "Going to", "Details", "Date", "Start time", "Start dashboard photo", "End time", "End dashboard photo", "Inside photo", "Problem reported", "Notes",
  "Start mileage", "End mileage", "Miles driven", "Start gas", "End gas", "Clean?", "Miles missing before this trip", "Does it make sense?", "Checked on"];
const OURS = 14;

function doPost(e) {
  let out;
  try {
    const b = JSON.parse(e.postData.contents);
    if (b.secret !== SECRET) out = { ok: false, error: "Wrong secret." };
    else if (b.action === "ping") { sheet_(); folder_(); out = { ok: true, sheet: SpreadsheetApp.getActive().getName() }; }
    else if (b.trip) out = save_(b.trip, b.photos || {});
    else out = { ok: false, error: "Nothing to save." };
  } catch (err) { out = { ok: false, error: String((err && err.message) || err) }; }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}
function sheet_() {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName("Trips") || ss.insertSheet("Trips", 0);
  if (sh.getRange(1, 1).getValue() !== HEAD[0]) {
    sh.getRange(1, 1, 1, HEAD.length).setValues([HEAD]).setFontWeight("bold");
    sh.setFrozenRows(1);
  }
  return sh;
}
function folder_() {
  const p = PropertiesService.getScriptProperties(), id = p.getProperty("folder");
  if (id) { try { const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (e) {} }
  const f = DriveApp.createFolder("TAG Vehicle Trip Photos");
  p.setProperty("folder", f.getId());
  return f;
}
function photo_(name, dataUrl) {
  const m = /^data:(image\\/[a-z]+);base64,(.+)$/.exec(dataUrl || "");
  if (!m) return "";
  const folder = folder_(), had = folder.getFilesByName(name);
  if (had.hasNext()) return had.next().getUrl();
  return folder.createFile(Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], name)).getUrl();
}
function save_(t, photos) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = sheet_(), links = t.links || {};
    ["start", "end", "inside"].forEach((k) => { if (photos[k]) links[k] = photo_(t.fileName + " " + k + ".jpg", photos[k]); });
    const last = sh.getLastRow();
    const ids = last > 1 ? sh.getRange(2, 1, last - 1, 1).getValues().map((r) => String(r[0])) : [];
    const at = ids.indexOf(t.id), row = at >= 0 ? at + 2 : last + 1;
    const safe = (v) => { v = String(v == null ? "" : v); return /^[=+\\-@]/.test(v) ? "'" + v : v; };
    const vals = [t.id, t.status, t.driver, t.vehicle, t.place, t.details, t.date, t.start, links.start, t.end, links.end, links.inside, t.problem, t.notes].map(safe);
    sh.getRange(row, 1, 1, OURS).setNumberFormat("@").setValues([vals]);
    SpreadsheetApp.flush();
    return { ok: true, links: links };
  } finally { lock.releaseLock(); }
}
`;
module.exports = { script: (secret) => SCRIPT.replace("__SECRET__", secret) };
