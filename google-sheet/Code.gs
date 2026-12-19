/**
 * Receives kitchen clip results from the Eufy clip downloader and writes them into this Google Sheet.
 *
 * Setup (once):
 *   1. Change TOKEN below to a password of your choice.
 *   2. Deploy > New deployment > type "Web app". Execute as: Me. Who has access: Anyone. Click Deploy.
 *   3. Copy the web app URL (it ends in /exec) and give it, with the TOKEN, to the downloader's setup.
 *
 * Tabs it creates:
 *   "Clips"        one row per clip (date, time, camera, faces, ...). Each clip is written once.
 *   "Daily totals" clips and faces per day, updated automatically.
 */
const TOKEN = 'change-this-password';

const HEADERS = ['Clip date', 'Clip time', 'Camera', 'Faces', 'Duration (s)', 'File', 'Details', 'Logged at'];
const FIELDS = ['clip_date', 'clip_time', 'camera', 'faces', 'duration_s', 'file', 'details', 'logged_at'];
const FILE_COL = FIELDS.indexOf('file') + 1;

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return reply({ ok: false, error: 'body is not JSON' });
  }
  if (body.token !== TOKEN) return reply({ ok: false, error: 'wrong Sheet password (TOKEN)' });

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ensureClipsSheet(ss);
    ensureDailySheet(ss);

    const last = sheet.getLastRow();
    const seen = new Set(
      last > 1 ? sheet.getRange(2, FILE_COL, last - 1, 1).getValues().map((r) => String(r[0])) : [],
    );
    const fresh = (body.rows || []).filter((r) => r && r.file && !seen.has(String(r.file)));
    if (fresh.length) {
      const values = fresh.map((r) => FIELDS.map((f) => (r[f] === undefined || r[f] === null ? '' : r[f])));
      sheet.getRange(last + 1, 1, values.length, FIELDS.length).setValues(values);
    }
    return reply({ ok: true, added: fresh.length });
  } finally {
    lock.releaseLock();
  }
}

function doGet() {
  return reply({ ok: true, message: 'The kitchen clip results endpoint is running.' });
}

function ensureClipsSheet(ss) {
  let sheet = ss.getSheetByName('Clips');
  if (!sheet) {
    sheet = ss.insertSheet('Clips', 0);
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold');
    // Keep dates and times as plain text so they group cleanly.
    sheet.getRange('A:B').setNumberFormat('@');
  }
  return sheet;
}

function ensureDailySheet(ss) {
  if (ss.getSheetByName('Daily totals')) return;
  const sheet = ss.insertSheet('Daily totals');
  sheet.getRange('A1').setFormula(
    "=QUERY(Clips!A:D, \"select A, count(A), sum(D) where A is not null and A <> '' group by A order by A desc " +
      "label A 'Date', count(A) 'Clips', sum(D) 'Faces'\", 1)",
  );
  sheet.setFrozenRows(1);
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
