// GBMA HRIS <-> Stock Room Inventory. A separate file beside Code.gs in the same Apps Script project; Code.gs is not changed.
// Add it: Extensions > Apps Script > + (next to Files) > Script, name it HRIS, paste, Save. Pick "hrisSetup" next to Run,
// click Run once, Allow. After that it runs by itself every 5 minutes:
//   1. items the Custodian released in the HRIS are taken from Stock In (oldest lot first) and written to Stock Out
//   2. the stock left of every item is sent to the HRIS
// It uses Code.gs's own helpers, column positions and lock, so the app and this file never write at the same time.
const HRIS_STOCK_URL = 'https://mgmbtqjgcmzeqsbdfnwp.supabase.co/rest/v1/rpc/hris_stock_sync';
const HRIS_STOCK_KEY = 'sb_publishable_yJcH8EhUDrX8BQs1hDALtA_zwro3XjH'; // public key, the same one the HRIS page uses
const HRIS_STOCK_TOKEN = 'PASTE_TOKEN_HERE';

function hrisSetup() {
  ScriptApp.getProjectTriggers().forEach(t => { if (t.getHandlerFunction() === 'hrisSync') ScriptApp.deleteTrigger(t); });
  hrisSync();
  ScriptApp.newTrigger('hrisSync').timeBased().everyMinutes(5).create();
}

function hrisSync() {
  const job = hrisCall_({});
  const done = withLock_(() => {
    try { syncRequests_(); } catch (e) { console.warn('Requests: ' + e); }
    hrisHideCopies_(job.copies);
    const out = job.jobs.map(hrisDeduct_);
    if (out.length) { SpreadsheetApp.flush(); refreshMaster_(); }
    return { done: out, items: hrisItems_() };
  });
  const res = hrisCall_({ items: done.items, done: done.done });
  console.log('HRIS: ' + done.items.length + ' items sent, ' + done.done.length + ' release(s) processed, ' + res.saved + ' saved');
}

function hrisCall_(body) {
  const r = UrlFetchApp.fetch(HRIS_STOCK_URL, { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { apikey: HRIS_STOCK_KEY }, payload: JSON.stringify(Object.assign({ token: HRIS_STOCK_TOKEN }, body)) });
  if (r.getResponseCode() !== 200) throw new Error('HRIS: ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 300));
  return JSON.parse(r.getContentText());
}

// one entry per item name + unit (the same name can be kept in two units, such as pcs and pack)
function hrisKey_(r) { return norm_(r[SI.DESC]) + '|' + norm_(r[SI.UNIT]); }
function hrisItems_() {
  const map = {};
  lots_().forEach(({ r }) => {
    if (!norm_(r[SI.DESC])) return;
    const k = hrisKey_(r), m = map[k] || (map[k] = { key: k, item: clean_(r[SI.DESC]), unit: clean_(r[SI.UNIT]), left: 0 });
    m.left = r4_(m.left + Math.max(0, num_(r[SI.REMAINING]) || 0));
  });
  return Object.keys(map).sort().map(k => map[k]);
}

// Deducts one release. An item already in Stock Out for this withdrawal (issued in the inventory app, or an earlier run
// whose answer was lost) is never deducted twice.
function hrisDeduct_(j) {
  const ids = [j.id, j.sub].concat(j.copies || []).filter(String), sub = j.sub || j.id, now = new Date(), rows = [];
  const outSh = sheet_(SH.STOCK_OUT), inSh = sheet_(SH.STOCK_IN);
  const before = {};
  rows_(outSh, HEADERS[SH.STOCK_OUT].length).forEach(r => {
    if (ids.indexOf(String(r[SO.SUB]).trim()) === -1) return;
    const k = norm_(r[SO.DESC]) + '|' + norm_(r[SO.UNIT]);
    before[k] = r4_((before[k] || 0) + (num_(r[SO.QTY]) || 0));
  });
  const all = lots_(), sum = ls => r4_(ls.reduce((s, l) => s + Math.max(0, num_(l.r[SI.REMAINING]) || 0), 0));
  const lines = j.lines.map(x => {
    const mine = all.filter(l => hrisKey_(l.r) === x.key), qty = r4_(Number(x.qty));
    if (x.key in before) return { key: x.key, status: 'already', qty: before[x.key], left: sum(mine) };
    if (!mine.length) return { key: x.key, status: 'missing', qty: 0, left: 0 };
    if (!(qty > 0) || qty > sum(mine)) return { key: x.key, status: 'short', qty: 0, left: sum(mine) };
    let left = qty;
    mine.filter(l => num_(l.r[SI.REMAINING]) > 0)
      .sort((a, b) => time_(a.r[SI.DATE]) - time_(b.r[SI.DATE]) || time_(a.r[SI.TS]) - time_(b.r[SI.TS]) || a.row - b.row)
      .forEach(l => {
        if (!(left > 0)) return;
        const rem = num_(l.r[SI.REMAINING]), take = r4_(Math.min(rem, left)), price = num_(l.r[SI.PRICE]) || 0;
        left = r4_(left - take);
        l.r[SI.REMAINING] = r4_(rem - take);
        rows.push({ l: l, out: [now, sub, clean_(j.name), clean_(j.email), String(l.r[SI.CODE]), String(l.r[SI.LOT]), clean_(l.r[SI.DESC]), take,
          clean_(l.r[SI.UNIT]), price, r2_(take * price), 'HRIS'] });
      });
    return { key: x.key, status: 'ok', qty: qty, left: sum(mine) };
  });
  if (rows.length) {
    // Stock Out first: if the run stops in between, the next one sees the item there and does not deduct it again
    outSh.getRange(outSh.getLastRow() + 1, 1, rows.length, rows[0].out.length).setValues(rows.map(x => x.out));
    rows.forEach(x => inSh.getRange(x.l.row, SI.REMAINING + 1).setValue(x.l.r[SI.REMAINING]));
  }
  hrisClose_([j.sub], 'Issued', 'Released in the HRIS', j.lines, lines);
  return { id: j.id, lines: lines };
}

// Closes the matching rows of the Requests tab, so the inventory app cannot issue them a second time.
// "Updated" in the Jotform Update column keeps "Retry Jotform updates" from editing the Jotform submission.
function hrisClose_(subs, status, note, asked, lines) {
  const sh = sheet_(SH.REQUESTS);
  rows_(sh, HEADERS[SH.REQUESTS].length).forEach((r, i) => {
    const sub = String(r[RQ.SUB]).trim();
    if (!sub || subs.indexOf(sub) === -1 || (clean_(r[RQ.STATUS]) || 'Pending') !== 'Pending') return;
    const n = (lines || []).findIndex((x, k) => norm_(asked[k].item) === norm_(r[RQ.DESC]) && (x.status === 'ok' || x.status === 'already'));
    sh.getRange(i + 2, RQ.STATUS + 1, 1, 5).setValues([[status, n > -1 ? lines[n].qty : 0, 'HRIS', new Date(), note]]);
    sh.getRange(i + 2, RQ.JFSYNC + 1).setValue('Updated by the HRIS');
  });
}
// Withdrawals filed in the HRIS are copied to Jotform; those copies are not requests of their own.
function hrisHideCopies_(copies) { if (copies && copies.length) hrisClose_(copies, 'In HRIS', 'Copy of a request filed in the HRIS', [], []); }
