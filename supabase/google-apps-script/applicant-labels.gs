// GBMA HRIS: applicant labels from this Google Sheet (the column A dropdown) to the HRIS Applicants page.
// Paste into the sheet: Extensions > Apps Script. Pick "setup" next to Run, click Run once, Allow.
// After that it runs by itself every 5 minutes. Column A = the label; the other columns are found by their header
// (Submission ID, Email, First Name / Last Name or Name, Submission Date).
const HRIS_URL = 'https://mgmbtqjgcmzeqsbdfnwp.supabase.co/rest/v1/rpc/hris_sheet_labels';
const HRIS_KEY = 'sb_publishable_yJcH8EhUDrX8BQs1hDALtA_zwro3XjH'; // public key, the same one the HRIS page uses
const HRIS_TOKEN = 'PASTE_TOKEN_HERE';

function setup() {
  ScriptApp.getProjectTriggers().forEach(t => { if (t.getHandlerFunction() === 'syncLabels') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('syncLabels').timeBased().everyMinutes(5).create();
  syncLabels();
}

function syncLabels() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  // the tab whose column A has the dropdown (else the first tab)
  let sh = null, rule = null;
  for (const s of ss.getSheets()) {
    const n = s.getLastRow();
    if (n < 2) continue;
    const v = s.getRange(2, 1, Math.min(n - 1, 200), 1).getDataValidations().map(x => x[0]).find(x => x);
    if (v) { sh = s; rule = v; break; }
  }
  sh = sh || ss.getSheets()[0];
  const data = sh.getDataRange().getValues();
  if (data.length < 2) return;
  const head = data[0].map(h => String(h).trim().toLowerCase());
  const col = re => head.findIndex((h, i) => i > 0 && re.test(h));
  const cSid = col(/submission\s*id|^id$/), cEmail = col(/e-?mail/), cFirst = col(/first\s*name/), cLast = col(/last\s*name|surname/);
  const cName = col(/^(full\s*)?name$|applicant'?s?\s*name|^pangalan/), cDate = col(/submission\s*date|date\s*applied|timestamp|^date$/);
  const tz = 'Asia/Manila';
  const day = v => {
    if (!v) return '';
    const d = v instanceof Date ? v : new Date(v);
    return isNaN(d) ? '' : Utilities.formatDate(d, tz, 'yyyy-MM-dd');
  };
  const cell = (r, c) => (c >= 0 && r[c] != null ? String(r[c]).trim() : '');
  const rows = data.slice(1).map(r => ({
    label: cell(r, 0),
    sid: cell(r, cSid),
    email: cell(r, cEmail),
    name: cFirst >= 0 || cLast >= 0 ? (cell(r, cFirst) + ' ' + cell(r, cLast)).trim() : cell(r, cName),
    date: cDate >= 0 ? day(r[cDate]) : ''
  })).filter(x => x.sid || x.email || x.name);
  // the dropdown's choices
  let options = [];
  if (rule) {
    const t = rule.getCriteriaType(), a = rule.getCriteriaValues();
    if (t === SpreadsheetApp.DataValidationCriteria.VALUE_IN_LIST) options = a[0];
    else if (t === SpreadsheetApp.DataValidationCriteria.VALUE_IN_RANGE) options = a[0].getValues().map(x => x[0]);
  }
  options = options.map(x => String(x).trim()).filter(Boolean);
  const res = UrlFetchApp.fetch(HRIS_URL, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { apikey: HRIS_KEY },
    payload: JSON.stringify({ token: HRIS_TOKEN, rows: rows, options: options, sheet: ss.getName() + ' / ' + sh.getName() })
  });
  Logger.log('Tab: ' + sh.getName() + ' | Choices: ' + options.join(', ') + ' | HRIS: ' + res.getResponseCode() + ' ' + res.getContentText());
}
