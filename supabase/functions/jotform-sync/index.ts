// Copies Jotform submissions into hris_docs:
//   GBMA Online Job Application Form -> "applicants" (only the answers are refreshed; HR's status and notes are kept)
//   GBMA Leave Form                  -> "leaves"  (new requests start as Pending)
//   GBMA Permit to Work              -> "permits" (new requests start as Pending, linked to their leave)
//   Overtime Request Form            -> "overtime" (new requests start as Pending)
//   GBMA Trip Ticket                 -> "trips"     (Owner approves only)
//   GBMA Purchase Requisition        -> "purchases" (Owner approves only)
//   Approve/Deny in the Jotform approval workflows is copied to requests still Pending in the HRIS,
//   and Approve/Decline done in the HRIS is sent back to those workflows
// Runs every 5 minutes from pg_cron, and on demand from the HRIS "Check Jotform now" buttons.
import { createClient } from "npm:@supabase/supabase-js@2.50.0";

const FORM_ID = "261088132496057";
const LEAVE_FORM = "261329099923466";
const PERMIT_FORM = "261331432840448";
const OT_FORM = "263009342008044";
const TRIP_FORM = "261328016783054";
const PURCHASE_FORM = "261331368603049";
const WITHDRAW_FORM = "261333015980452";
const WITHDRAW_FROM = "2026-11-05"; // older ones are trials made while the form was being set up
const JF = "https://api.jotform.com";
const PAGE = 1000;
const BUCKET = "hris-files";
const MAX_FILES = 40; // files copied per run; the rest are copied on the next runs

const env = (k: string) => Deno.env.get(k) ?? "";
const sb = createClient(env("SUPABASE_URL"), env("HRIS_SECRET_KEY"), { auth: { persistSession: false } });
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sync-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// ---------- answer helpers ----------
type A = Record<string, { answer?: unknown; prettyFormat?: string }>;
const s = (v: unknown) => (v == null ? "" : String(v).trim());
const txt = (a: A, q: string) => s(a[q]?.answer);
const date = (a: A, q: string) => {
  const v = a[q]?.answer as { year?: string; month?: string; day?: string } | undefined;
  return v && v.year && v.month && v.day ? `${v.year}-${v.month.padStart(2, "0")}-${v.day.padStart(2, "0")}` : "";
};
const addr = (a: A, q: string) => {
  const v = a[q]?.answer as Record<string, string> | undefined;
  if (!v || typeof v !== "object") return txt(a, q);
  return ["addr_line1", "addr_line2", "city", "state", "postal", "country"].map((k) => s(v[k])).filter(Boolean).join(", ");
};
const phone = (a: A, q: string) => {
  const v = a[q]?.answer as { full?: string } | string | undefined;
  return typeof v === "object" && v ? s(v.full) : s(v);
};
const name = (a: A, q: string) => {
  const v = a[q]?.answer as Record<string, string> | undefined;
  return v && typeof v === "object" ? [v.prefix, v.first, v.middle, v.last, v.suffix].map(s).filter(Boolean).join(" ") : txt(a, q);
};
const pick = (a: A, q: string) => {
  const v = a[q]?.answer;
  return Array.isArray(v) ? v.map(s).filter(Boolean).join(", ") : s(v);
};
const list = (a: A, q: string, keys: Record<string, string>) => {
  let rows: Record<string, unknown>[] = [];
  try { rows = JSON.parse(txt(a, q) || "[]"); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => Object.fromEntries(Object.entries(keys).map(([to, from]) => [to, s(r?.[from])])))
    .filter((r) => Object.values(r).some(Boolean));
};
const school = (a: A, n: string, y: string, l: string, h: string, c?: string, m?: string) => {
  const r: Record<string, string> = { school: txt(a, n), years: txt(a, y), location: addr(a, l), honors: txt(a, h) };
  if (c) r.course = txt(a, c);
  if (m) r.major = txt(a, m);
  return r;
};

function toForm(a: A) {
  return {
    position: txt(a, "3"), desiredSalary: txt(a, "4"), availableFrom: date(a, "5"), dateApplied: date(a, "6"),
    lastName: txt(a, "8"), firstName: txt(a, "9"), middleName: txt(a, "10"), suffix: txt(a, "11"),
    height: txt(a, "13"), weight: txt(a, "14"), presentAddress: addr(a, "15"), facebook: addr(a, "153"),
    mobile: phone(a, "17"), email: txt(a, "18"), age: txt(a, "19"), birthDate: date(a, "20"), birthPlace: txt(a, "21"),
    civilStatus: txt(a, "22"), citizenship: txt(a, "23"), religion: txt(a, "24"), gender: txt(a, "25"),
    sss: txt(a, "26"), tin: txt(a, "27"), philhealth: txt(a, "28"), pagibig: txt(a, "29"),
    spouseName: txt(a, "31"), spouseOccupation: txt(a, "32"), childrenCount: txt(a, "34"),
    children: list(a, "35", { name: "Name", age: "Age", birthDate: "Date of Birth" }),
    father: { name: txt(a, "36"), age: txt(a, "37"), birthDate: date(a, "38"), occupation: txt(a, "39"), address: addr(a, "40") },
    mother: { name: txt(a, "41"), age: txt(a, "42"), birthDate: date(a, "43"), occupation: txt(a, "44"), address: addr(a, "45") },
    siblings: list(a, "46", { name: "Name", age: "Age", birthDate: "Date of Birth", occupation: "Occupation", address: "Address" }),
    emergency: { name: name(a, "48"), relationship: txt(a, "49"), address: addr(a, "50"), phone: phone(a, "51") },
    currentlyEmployed: pick(a, "53"), formerEmployee: pick(a, "54"), formerWhen: txt(a, "55"),
    hasRelatives: pick(a, "56"), relatives: txt(a, "57"),
    overtime: pick(a, "58"), overtimeReason: txt(a, "59"), sundays: pick(a, "60"), sundaysReason: txt(a, "61"),
    education: {
      primary: school(a, "63", "65", "64", "68"),
      secondary: school(a, "69", "71", "70", "74"),
      tertiary: school(a, "75", "77", "76", "80", "78", "79"),
      vocational: school(a, "81", "83", "82", "86", "84", "85"),
    },
    otherQualifications: txt(a, "94"), equipment: txt(a, "95"), licenses: txt(a, "96"), skills: txt(a, "97"),
    employment: list(a, "99", {
      employer: "Name of Employer", location: "Location", title: "Job Title", nature: "Nature of the Company",
      salary: "Salary", from: "From", to: "To",
    }),
    references: [
      { name: name(a, "137"), occupation: txt(a, "138"), address: addr(a, "139"), phone: phone(a, "140") },
      { name: name(a, "141"), occupation: txt(a, "142"), address: addr(a, "143"), phone: phone(a, "144") },
    ].filter((r) => r.name),
    signatureUrl: txt(a, "150"),
  };
}

// ---------- auth: cron token or a signed-in HRIS user ----------
async function allowed(req: Request) {
  const tok = req.headers.get("x-sync-token");
  if (tok && tok === env("SYNC_TOKEN")) return true;
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return false;
  const { data, error } = await sb.auth.getUser(jwt);
  return !error && !!data.user;
}

// ---------- leaves and permits ----------
type Sub = { id: string; status: string; created_at: string; updated_at: string | null; answers: A };
type Doc = Record<string, any>;
type File = { id?: string; name: string; type?: string; size?: number; at?: string; url?: string; source: string; error?: string };

// The API gives times in US Eastern time (EDT/EST), not the account's Asia/Singapore setting:
// submissions at 8 AM in Manila come in as 20:00 the day before.
const nyOffset = (ms: number) => Number(/GMT([+-]\d+)/.exec(new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", timeZoneName: "shortOffset" }))?.[1] ?? -5);
const isoAt = (t: string) => { const u = Date.parse(t.replace(" ", "T") + "Z"); return new Date(u - nyOffset(u) * 36e5).toISOString(); };
const iso = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
const addDays = (d: string, n: number) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return iso(x); };
const sunday = (d: string) => new Date(d + "T00:00:00Z").getUTCDay() === 0;
const workdays = (a: string, b: string) => { let n = 0; for (let d = a; d <= b; d = addDays(d, 1)) if (!sunday(d)) n++; return n; };
const nextWorkday = (d: string) => { let x = addDays(d, 1); if (sunday(x)) x = addDays(x, 1); return x; };
const hhmm = (h?: string, m?: string, ap?: string) => (h ? `${h}:${m || "00"}${ap ? " " + ap : ""}` : "");
const schedule = (a: A, q: string) => {
  const v = a[q]?.answer as Record<string, string> | undefined;
  if (!v || typeof v !== "object") return "";
  return [hhmm(v.hourSelect, v.minuteSelect, v.ampm), hhmm(v.hourSelectRange, v.minuteSelectRange, v.ampmRange)].filter(Boolean).join(" – ");
};
const urls = (a: A, q: string) => {
  const v = a[q]?.answer;
  return (Array.isArray(v) ? v : [v]).map(s).filter((x) => /^https:\/\/\S+$/.test(x));
};
const parts = (a: A, q: string) => {
  const v = a[q]?.answer as Record<string, string> | undefined;
  return v && typeof v === "object" ? { first: s(v.first), middle: s(v.middle), last: s(v.last), suffix: s(v.suffix) } : { first: "", middle: "", last: txt(a, q), suffix: "" };
};

// Employee ID typed by the employee, e.g. "Gbma07-02-025" or "GBMA01-25-37": compared without case, separators or leading zeros.
const idKey = (v: string) => s(v).toUpperCase().replace(/\d+/g, (n) => String(+n)).replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "");
const low = (v: string) => s(v).toLowerCase().replace(/\s+/g, " ");
// By name when the ID does not match: same last name, and the first name as typed, with the middle name
// (some type "Diane" + "Rose" for "Diane Rose"), or the same first word. Only a single match counts.
function matcher(emps: Doc[]) {
  const byId = new Map<string, Doc>();
  for (const e of emps) if (e.empNo) byId.set(idKey(e.empNo), e);
  return (empNo: string, n: { first: string; middle: string; last: string }) => {
    const e = empNo ? byId.get(idKey(empNo)) : undefined;
    if (e) return e;
    const last = low(n.last), first = low(n.first), both = low(`${n.first} ${n.middle}`);
    if (!last || !first) return undefined;
    const same = emps.filter((x) => low(x.lastName) === last);
    for (const ok of [(f: string) => f === first || f === both, (f: string) => f.split(" ")[0] === first.split(" ")[0]]) {
      const m = same.filter((x) => ok(low(x.firstName)));
      if (m.length === 1) return m[0];
      if (m.length > 1) return undefined;
    }
    return undefined;
  };
}

const LEAVE_TYPE: Record<string, string> = {
  "sick leave": "Sick", "vacation leave": "Vacation", "maternity leave": "Maternity", "paternity leave": "Paternity",
  "emergency leave": "Emergency", "solo parents leave": "Solo Parent", "solo parent leave": "Solo Parent",
  "half day leave": "Half Day", "undertime leave": "Undertime", "personal leave": "Personal",
};
const leaveType = (v: string) => LEAVE_TYPE[v.toLowerCase()] ?? (v.replace(/\s*leave$/i, "") || "Other");

const MIME: Record<string, string> = { pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };
let copied = 0;
async function copyFile(url: string): Promise<File> {
  const name = decodeURIComponent(url.split("?")[0].split("/").pop() || "file").slice(0, 140);
  const type = MIME[(name.split(".").pop() || "").toLowerCase()];
  if (!type) return { name, url, source: "jotform", error: "type" };
  if (copied >= MAX_FILES) return { name, url, source: "jotform", error: "later" };
  copied++;
  try {
    const r = await fetch(`${url}${url.includes("?") ? "&" : "?"}apiKey=${encodeURIComponent(env("JOTFORM_API_KEY"))}`);
    if (!r.ok) return { name, url, source: "jotform", error: "download" };
    const buf = new Uint8Array(await r.arrayBuffer());
    if (buf.length > 20 * 1048576) return { name, url, source: "jotform", error: "size" };
    const id = crypto.randomUUID().replace(/-/g, "");
    const { error } = await sb.storage.from(BUCKET).upload(id, buf, { contentType: type, upsert: false });
    if (error) return { name, url, source: "jotform", error: "upload" };
    return { id, name, type, size: buf.length, at: new Date().toISOString(), url, source: "jotform" };
  } catch {
    return { name, url, source: "jotform", error: "download" };
  }
}
// New submissions: copy every file. Already stored: retry only files not copied yet (left for later, or a failed download).
const final = (f: File) => !!f.id || f.error === "type" || f.error === "size" || !f.url;
async function files(list: string[], prev?: File[]) {
  if (!prev) return Promise.all(list.map(copyFile));
  if (prev.every(final)) return null;
  return Promise.all(prev.map((f) => (final(f) ? f : copyFile(f.url!))));
}

async function fetchSubs(form: string, since: string) {
  const out: Sub[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const u = new URL(`${JF}/form/${form}/submissions`);
    u.searchParams.set("limit", String(PAGE));
    u.searchParams.set("offset", String(offset));
    u.searchParams.set("orderby", "created_at");
    if (since) u.searchParams.set("filter", JSON.stringify({ "created_at:gt": since }));
    const r = await fetch(u, { headers: { APIKEY: env("JOTFORM_API_KEY") } });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || j.responseCode !== 200) throw new Error(`jotform request failed (${r.status}) ${j?.message ?? ""}`);
    const subs = (j.content ?? []) as Sub[];
    out.push(...subs);
    if (subs.length < PAGE) break;
  }
  // copies of requests filed in the HRIS carry the HRIS record's id in "HRIS Ref": they are never imported as new requests
  return out.filter((x) => {
    const ref = s(Object.values(x.answers ?? {}).find((q) => (q as Doc)?.name === "hrisRef")?.answer);
    if (ref) copies.set(ref, x.id);
    return x.status === "ACTIVE" && !ref;
  }).sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
}
const copies = new Map<string, string>(); // HRIS record id -> submission id, as seen in this run
// Look back 2 days from the newest stored submission (catches late edits). Full: everything.
async function sinceFor(rpc: string, args: Record<string, string>, full: boolean) {
  if (full) return "";
  const { data: last } = await sb.rpc(rpc, args);
  return last ? new Date(new Date(last.replace(" ", "T") + "Z").getTime() - 2 * 864e5).toISOString().slice(0, 19).replace("T", " ") : "";
}
async function docs(col: string) {
  const { data, error } = await sb.rpc("hris_jotform_docs", { col });
  if (error) throw new Error(error.message);
  return (data ?? []) as Doc[];
}
async function save(col: string, rows: unknown[]) {
  let n = 0;
  for (let i = 0; i < rows.length; i += 200) {
    const { data, error } = await sb.rpc("hris_upsert_jotform", { col, rows: rows.slice(i, i + 200) });
    if (error) throw new Error(error.message);
    n += Number(data ?? 0);
  }
  return n;
}
// Files that need a retry are in records older than the incremental window, so those are revisited too.
const retryIds = (stored: Map<string, Doc>) => [...stored.values()].filter((d) => d.source === "jotform" && (d.attachments ?? []).some((f: File) => !final(f))).map((d) => d.jotform?.submissionId as string);
async function withRetries(form: string, since: string, stored: Map<string, Doc>) {
  const subs = await fetchSubs(form, since);
  const have = new Set(subs.map((x) => x.id));
  for (const sid of retryIds(stored)) {
    if (!sid || have.has(sid)) continue;
    const r = await fetch(`${JF}/submission/${sid}`, { headers: { APIKEY: env("JOTFORM_API_KEY") } });
    const j = await r.json().catch(() => null);
    if (r.ok && j?.content?.status === "ACTIVE") subs.push(j.content as Sub);
  }
  return subs;
}

async function syncLeaves(full: boolean, match: ReturnType<typeof matcher>, stored: Map<string, Doc>) {
  const subs = await withRetries(LEAVE_FORM, await sinceFor("hris_jotform_last_created", { col: "leaves" }, full), stored);
  const rows = [];
  for (const x of subs) {
    const a = x.answers ?? {}, id = `jf-${x.id}`, prev = stored.get(id);
    const n = parts(a, "15"), empNo = txt(a, "20"), e = match(empNo, n);
    const type = leaveType(txt(a, "8")), part = type === "Half Day" || type === "Undertime";
    const from = date(a, "9"), back = date(a, "10");
    // "Return Date" is the day the employee is back; the leave ends the workday before it (or on the same day).
    let to = from;
    if (from && back > from && !part) { to = addDays(back, -1); while (sunday(to) && to > from) to = addDays(to, -1); }
    let days = !from ? 0 : part ? 0.5 : Math.max(1, workdays(from, to));
    // A mistyped return date (e.g. October for May) is caught by the form's own "No. of Days"; that count is used instead.
    const jd = Math.max(1, Math.round(Number(txt(a, "21")) || 0));
    if (from && !part && Number(txt(a, "21")) > 0 && days > jd + 1) {
      to = from;
      for (let k = 1; k < jd;) { to = addDays(to, 1); if (!sunday(to)) k++; }
      days = jd;
    }
    const jotform = {
      submissionId: x.id, formId: LEAVE_FORM, createdAt: x.created_at, updatedAt: x.updated_at,
      name: [n.first, n.middle, n.last, n.suffix].filter(Boolean).join(" "), firstName: n.first, lastName: n.last,
      empNo, email: txt(a, "28"), site: txt(a, "5"), dateHired: date(a, "19"), leaveType: txt(a, "8"),
      leaveDate: s((a["9"]?.answer as Doc)?.datetime), returnDate: s((a["10"]?.answer as Doc)?.datetime), days: txt(a, "21"), schedule: schedule(a, "27"),
    };
    const sync = { type, from, to, days, reason: txt(a, "24"), jotform };
    const fill = e ? { employeeId: e.id, client: e.client ?? "", site: e.site ?? "" } : {};
    const att = await files(urls(a, "11"), prev?.attachments);
    if (!prev) rows.push({ id, data: { source: "jotform", employeeId: "", client: "", site: "", ...fill, ...sync, attachments: att, status: "Pending", filedAt: isoAt(x.created_at) }, sync, fill });
    else rows.push({ id, sync, fill, ...(att ? { set: { attachments: att } } : {}) });
  }
  return { fetched: subs.length, written: await save("leaves", rows) };
}

async function syncPermits(full: boolean, match: ReturnType<typeof matcher>, stored: Map<string, Doc>, leaves: Doc[]) {
  const subs = await withRetries(PERMIT_FORM, await sinceFor("hris_jotform_last_created", { col: "permits" }, full), stored);
  const byLeave = new Map(leaves.map((l) => [l.id, l]));
  // PTW{year}-{month}-{series per year}, continuing from the numbers already used
  const used: Record<string, number> = {};
  for (const p of stored.values()) { const m = /^PTW(\d{4})-\d{2}-(\d{4})$/.exec(p.no ?? ""); if (m) used[m[1]] = Math.max(used[m[1]] ?? 0, +m[2]); }
  const rows = [];
  for (const x of subs) {
    const a = x.answers ?? {}, id = `jf-${x.id}`, prev = stored.get(id);
    const n = parts(a, "10"), empNo = txt(a, "11"), e = match(empNo, n);
    const start = date(a, "17"), end = date(a, "18") || start, filed = date(a, "7"), leaveSid = txt(a, "28").replace(/\D/g, "");
    // The leave this permit is for: the Submission ID# the employee typed, else the employee's leave that overlaps the absence.
    let l = leaveSid ? byLeave.get(`jf-${leaveSid}`) : undefined;
    if (!l && e && start) l = leaves.filter((v) => v.employeeId === e.id && v.from <= end && v.to >= start).sort((p, q) => (q.from < p.from ? -1 : 1))[0];
    const leaveTo = l?.to || end;
    const jotform = {
      submissionId: x.id, formId: PERMIT_FORM, createdAt: x.created_at, updatedAt: x.updated_at,
      name: [n.first, n.middle, n.last, n.suffix].filter(Boolean).join(" "), firstName: n.first, lastName: n.last,
      empNo, email: txt(a, "26"), site: txt(a, "29"), leaveSubmissionId: txt(a, "28"), dateFiled: filed,
      startDate: start, endDate: end, days: txt(a, "15"), schedule: schedule(a, "20"),
    };
    const sync = { returnDate: filed && filed > leaveTo ? filed : leaveTo ? nextWorkday(leaveTo) : filed, jotform };
    const fill: Doc = {
      ...(e ? { employeeId: e.id, client: e.client ?? "", site: e.site ?? "" } : {}),
      ...(l ? { leaveId: l.id, leaveType: l.type, leaveFrom: l.from, leaveTo: l.to, leaveDays: l.days } : {}),
    };
    const att = await files(urls(a, "23").concat(urls(a, "27")), prev?.attachments);
    if (!prev) {
      const ph = new Date(isoAt(x.created_at)).getTime() + 8 * 36e5, d = new Date(ph);
      const yr = String(d.getUTCFullYear()), mo = String(d.getUTCMonth() + 1).padStart(2, "0");
      used[yr] = (used[yr] ?? 0) + 1;
      rows.push({ id, data: { source: "jotform", no: `PTW${yr}-${mo}-${String(used[yr]).padStart(4, "0")}`, employeeId: "", leaveId: "", client: "", site: "",
        leaveType: "", leaveFrom: start, leaveTo: end, leaveDays: Number(txt(a, "15")) || (start ? workdays(start, end) : 0),
        ...fill, ...sync, note: "", attachments: att, status: "Pending", filedAt: isoAt(x.created_at) }, sync, fill });
    } else rows.push({ id, sync, fill, ...(att ? { set: { attachments: att } } : {}) });
  }
  return { fetched: subs.length, written: await save("permits", rows) };
}

// Overtime Request Form: Employee Name (2), ID Number (9), Email (8), Department (3), Date of Overtime (4),
// Hours Requested (5), Reason for Overtime (6). The employee is found by ID number or name, else by a unique email.
async function syncOvertime(full: boolean, match: ReturnType<typeof matcher>, stored: Map<string, Doc>, emps: Doc[]) {
  const subs = await fetchSubs(OT_FORM, await sinceFor("hris_jotform_last_created", { col: "overtime" }, full));
  const rows = [];
  for (const x of subs) {
    const a = x.answers ?? {}, id = `jf-${x.id}`, prev = stored.get(id);
    const n = parts(a, "2"), empNo = txt(a, "9"), email = low(txt(a, "8"));
    const byMail = email ? emps.filter((v) => low(v.email) === email) : [];
    const e = match(empNo, n) ?? (byMail.length === 1 ? byMail[0] : undefined);
    const jotform = {
      submissionId: x.id, formId: OT_FORM, createdAt: x.created_at, updatedAt: x.updated_at,
      name: [n.first, n.middle, n.last, n.suffix].filter(Boolean).join(" "), firstName: n.first, lastName: n.last,
      empNo, email: txt(a, "8"), department: txt(a, "3"), date: date(a, "4"), hours: txt(a, "5"),
    };
    const sync = { date: date(a, "4"), hours: Number(txt(a, "5")) || 0, department: txt(a, "3"), reason: txt(a, "6"), jotform };
    const fill = e ? { employeeId: e.id, client: e.client ?? "", site: e.site ?? "" } : {};
    if (!prev) rows.push({ id, data: { source: "jotform", employeeId: "", client: "", site: "", ...fill, ...sync, status: "Pending", filedAt: isoAt(x.created_at) }, sync, fill });
    else rows.push({ id, sync, fill });
  }
  return { fetched: subs.length, written: await save("overtime", rows) };
}

// ---------- decisions from the Jotform approval workflows ----------
// "GBMA Leave Form: Workflow" and "GBMA Permit to Work: Workflow" send each submission to HR Staff, then Gladys
// Espedillon, who Approve or Deny it in Jotform. A request still Pending in the HRIS takes the same decision once the
// workflow is finished; one HR already decided in the HRIS is left alone (the upsert applies "sync" only while Pending).
const SIL_TYPES = ["Vacation", "Sick", "Service Incentive"];
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const addMonths = (d: string, n: number) => {
  const [y, m, day] = d.split("-").map(Number);
  const r = new Date(Date.UTC(y, m - 1 + n, 1)), last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, last));
  return iso(r);
};
// Leave credits available on asOf, as leaveCredit() in the HRIS computes them: deployed SIL (Sick + Vacation combined,
// from the 1st anniversary), Head Office Vacation and Sick separately per calendar year from the regularization month
// (7/8/9 days a year for service years 1-5/6-10/11+), Solo Parent 5 and Paternity 7 days per calendar year.
const FIXED_DAYS: Record<string, number> = { "Solo Parent": 5, Paternity: 7 };
const hoDays = (n: number) => (n >= 11 ? 9 : n >= 6 ? 8 : 7);
function creditPool(e: Doc, type: string) {
  if (FIXED_DAYS[type]) return type;
  if (!SIL_TYPES.includes(type)) return null;
  return e.client === "Head Office" ? (type === "Sick" ? "Sick" : "Vacation") : "sil";
}
function creditAvailable(e: Doc | undefined, leaves: Doc[], type: string, from: string, day: string) {
  const pool = e && creditPool(e, type);
  if (!e || !pool) return 0;
  const asOf = pool !== "sil" && (from || "").slice(0, 4) > day.slice(0, 4) ? from.slice(0, 4) + "-01-01" : day;
  const used = (a: string, b: string) => leaves.filter((l) => l.employeeId === e.id && creditPool(e, l.type) === pool && l.status === "Approved" && l.from >= a && l.from < b)
    .reduce((t, l) => t + (l.creditDays != null ? l.creditDays : l.days || 0), 0);
  const Y = +asOf.slice(0, 4), y0 = `${Y}-01-01`, y1 = `${Y + 1}-01-01`;
  if (pool === "Solo Parent" && !e.soloParent) return 0;
  if (FIXED_DAYS[pool]) return Math.max(0, r4(FIXED_DAYS[pool] - used(y0, y1)));
  if (pool !== "sil") {
    const reg = e.regularizedOn;
    if (!reg || asOf < reg) return 0;
    // credited on the 30th of each month (last day of February). The first credit month is the regularization month
    // when regularized on or before the 15th, otherwise the next month.
    const st = +reg.slice(8, 10) <= 15 ? reg.slice(0, 7) : addMonths(reg.slice(0, 7) + "-01", 1).slice(0, 7);
    const rY = +st.slice(0, 4), rM = +st.slice(5, 7);
    if (Y < rY) return 0;
    let months = 0;
    for (let k = Y === rY ? rM : 1; k <= 12; k++) {
      const d = `${Y}-${String(k).padStart(2, "0")}-${String(Math.min(30, new Date(Date.UTC(Y, k, 0)).getUTCDate())).padStart(2, "0")}`;
      if (d <= asOf) months++;
    }
    // the monthly credit is days/12 cut to 2 decimals (7 days = 0.58); December gets the rest of the year's days (0.62)
    const days = hoDays(Y - rY + 1), rate = Math.floor((days * 100) / 12 + 1e-9) / 100, startM = Y === rY ? rM : 1;
    let earned = 0;
    for (let k = startM; k < startM + months; k++) earned += k === 12 ? r4(days - 11 * rate) : rate;
    return Math.max(0, r4(earned - used(y0, y1)));
  }
  if (!e.hireDate || asOf < addMonths(e.hireDate, 12)) return 0;
  let k = 1;
  while (addMonths(e.hireDate, 12 * (k + 1)) <= asOf) k++;
  const anniv = addMonths(e.hireDate, 12 * k), next = addMonths(e.hireDate, 12 * (k + 1));
  let months = 0;
  while (months < 12 && addMonths(anniv, months + 1) <= asOf) months++;
  return Math.max(0, r4((5 / 12) * months - used(anniv, next)));
}
async function instance(sid: string) {
  const r = await fetch(`${JF}/workflow/instance/${sid}`, { headers: { APIKEY: env("JOTFORM_API_KEY") } });
  const j = await r.json().catch(() => null);
  return r.ok && j?.responseCode === 200 ? (j.content as Doc) : null;
}
type Step = { by: string; outcome: string; comment: string; at: string };
function steps(w: Doc): Step[] {
  const comment = new Map<string, string>();
  for (const t of w.taskList ?? []) comment.set(String(t.properties?.submissionID ?? ""), s(t.properties?.comment));
  return (w.thread ?? []).filter((t: Doc) => t.action_type === "APPROVE_REJECT").sort((a: Doc, b: Doc) => (a.created_at < b.created_at ? -1 : 1)).map((t: Doc) => {
    const v = JSON.parse(t.action_value || "{}");
    return { by: s(t.user?.name) || s(v.assigneeEmail), outcome: v.type === "APPROVE" ? "Approved" : "Denied", comment: s(v.comment) || comment.get(String(v.submissionID ?? "")) || "", at: isoAt(t.created_at) };
  });
}
async function syncDecisions(col: "leaves" | "permits" | "overtime", emps: Map<string, Doc>) {
  const all = await docs(col), leaves = col === "leaves" ? all : [];
  const open = all.filter((d) => d.source === "jotform" && d.status === "Pending" && d.jotform?.submissionId);
  const found: { d: Doc; w: Doc }[] = [];
  for (let i = 0; i < open.length; i += 8) {
    const ws = await Promise.all(open.slice(i, i + 8).map((d) => instance(d.jotform.submissionId)));
    ws.forEach((w, k) => { if (w) found.push({ d: open[i + k], w }); });
  }
  const rows = [];
  // in the order they were decided, so each credit deduction sees the ones before it
  const at = (x: { w: Doc }) => steps(x.w).at(-1)?.at ?? "";
  for (const { d, w } of found.sort((a, b) => (at(a) < at(b) ? -1 : 1))) {
    const st = steps(w), done = w.status === "COMPLETED" && w.approvalSummary?.status === "COMPLETED";
    const status = !done ? "" : w.approvalSummary.text === "Approve" ? "Approved" : w.approvalSummary.text === "Deny" ? "Declined" : "";
    const jotformDecision = { outcome: status, steps: st };
    // approving needs the 201 file (leave credits); it waits until HR links the request
    if (!status || (status === "Approved" && !emps.has(d.employeeId))) {
      if (st.length && JSON.stringify(d.jotformDecision ?? null) !== JSON.stringify(jotformDecision)) rows.push({ id: d.id, sync: { jotformDecision } });
      continue;
    }
    const last = st.at(-1)?.at || new Date().toISOString();
    // the approvers' comments stay in jotformDecision: they are internal notes (credit balances), and remarks print on the permit
    const o: Doc = { status, jotformDecision, decidedAt: last, decidedBy: "", decidedVia: "jotform" };
    const day = iso(new Date(new Date(last).getTime() + 8 * 36e5));
    const emp = emps.get(d.employeeId);
    // HR's With pay / Without pay choice in the HRIS (d.pay, d.payDays) decides; without one the credits do
    if (col === "leaves" && status === "Approved" && emp && d.pay) {
      const paid = d.pay === "with" ? Math.min(d.days || 0, d.payDays ?? d.days ?? 0) : 0;
      if (creditPool(emp, d.type)) o.creditDays = r4(Math.min(paid, creditAvailable(emp, leaves, d.type, d.from, day)));
      o.unpaidDays = r4((d.days || 0) - paid);
    } else if (col === "leaves" && status === "Approved" && emp && creditPool(emp, d.type)) {
      o.creditDays = r4(Math.min(d.days || 0, creditAvailable(emp, leaves, d.type, d.from, day)));
      o.unpaidDays = r4((d.days || 0) - o.creditDays);
    }
    if (col === "permits" && status === "Approved") o.issuedOn = day;
    Object.assign(d, o);
    rows.push({ id: d.id, sync: o });
  }
  return { checked: open.length, decided: rows.filter((r) => r.sync.status).length, written: await save(col, rows) };
}

// ---------- decisions made in the HRIS -> the Jotform approval workflows ----------
// When a Jotform request is approved or declined in the HRIS, its open approval steps are completed with the same
// outcome (POST /workflow/task/<id>/complete, needs a full-access key in JOTFORM_WRITE_KEY), with who decided and the
// remarks as the comment. Approval has two steps: HR's approval in the HRIS (hrApproval, the request stays Pending)
// completes only the HR step, so the final approver (Gladys) still approves in Jotform or in the HRIS; the Owner's
// decision ("Owner" = Gladys, HRIS account gladness311) finishes the workflow. The results are kept in
// jotformPushHR and jotformPush so each step is sent once.
const MAX_PUSH = 10; // requests per run; the rest go on the next runs
const FINAL_APPROVER = "gladness311@gmail.com";
const APPROVERS: Record<string, string> = { HR: "hrd02.goldenbear@gmail.com", Owner: FINAL_APPROVER };
async function jfWrite(path: string, body?: unknown) {
  const r = await fetch(`${JF}${path}`, {
    method: body ? "POST" : "GET",
    headers: { APIKEY: env("JOTFORM_WRITE_KEY"), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || j?.responseCode !== 200) throw new Error(`${r.status} ${j?.message ?? ""}`.trim());
  return j.content as Doc;
}
async function pushDecisions(col: "leaves" | "permits" | "overtime" | "trips" | "purchases" | "withdrawals") {
  if (!env("JOTFORM_WRITE_KEY")) return { skipped: "no JOTFORM_WRITE_KEY" };
  const hrOnly = (d: Doc) => d.status === "Pending" && !!d.hrApproval && !d.jotformPushHR;
  const todo = (await docs(col)).filter((d) => d.source === "jotform" && d.jotform?.submissionId && (hrOnly(d) ||
    (!d.jotformPush && (d.status === "Approved" || d.status === "Declined") && d.decidedVia !== "jotform"))).slice(0, MAX_PUSH);
  const rows = [];
  const { data: users } = todo.length ? await sb.rpc("hris_jotform_names") : { data: [] };
  const names = new Map(((users ?? []) as Doc[]).map((u) => [u.id, s(u.name)]));
  for (const d of todo) {
    const hr = hrOnly(d), outcome = hr ? "Approved" : d.status, done: string[] = [];
    const type = outcome === "Approved" ? "APPROVE" : "DENY", rem = s(hr ? d.hrApproval.remarks : d.remarks);
    // e.g. "Approved in HRIS by HR (hrd02.goldenbear@gmail.com): 1st SL of the month, allowable w/o medcert"
    const by = hr ? (col === "withdrawals" ? "Custodian" : "HR") : s(d.decidedName), owner = by === "Owner";
    const who = APPROVERS[by] ? `${by} (${APPROVERS[by]})` : by || names.get(d.decidedBy) || "HR";
    const comment = `${outcome} in HRIS by ${who}${rem ? ": " + rem : ""}`;
    let result = "sent";
    try {
      // completing the HR step opens the final approver's, so the Owner's decision looks again after each step
      for (let round = 0; round < 5; round++) {
        const w = await jfWrite(`/workflow/instance/${d.jotform.submissionId}`);
        const open = (w.taskList ?? []).filter((t: Doc) => t.status === "ACTIVE" && s(t.properties?.taskName) === "Approval");
        const mine = owner ? open : open.filter((t: Doc) => s(t.properties?.assigneeEmail).toLowerCase() !== FINAL_APPROVER);
        if (done.length && !mine.length) break;
        if (w.status === "COMPLETED") { result = "already finished in Jotform"; break; }
        if (!mine.length) { result = open.length ? "HR step already done; waiting for the final approver" : "no open approval step"; break; }
        for (const t of mine) {
          const task = await jfWrite(`/workflow/task/${t.id}`);
          const outcome = (task.element?.outcomes ?? []).find((o: Doc) => o.type === type);
          if (!outcome) throw new Error(`no ${type} button on the approval step`);
          await jfWrite(`/workflow/task/${t.id}/complete`, { outcomeID: outcome.outcomeID, comment });
          done.push(s(t.properties?.assigneeEmail));
        }
        // trip tickets and requisitions have one approval step, and completing it sends an email: never send it twice
        if (!owner || col === "trips" || col === "purchases" || col === "withdrawals") break;
      }
    } catch (e) {
      result = "error: " + String((e as Error)?.message ?? e);
    }
    // errors are retried on the next runs, up to 3 times
    // sync.jotform is sent back unchanged: the upsert rewrites it on decided records
    const errKey = hr ? "jotformPushHRError" : "jotformPushError", tries = (d[errKey]?.tries ?? 0) + 1, keep = { jotform: d.jotform };
    if (result.startsWith("error") && tries < 3) { rows.push({ id: d.id, sync: keep, set: { [errKey]: { tries, result, at: new Date().toISOString() } } }); continue; }
    rows.push({ id: d.id, sync: keep, set: { [hr ? "jotformPushHR" : "jotformPush"]: { outcome, steps: done, result, at: new Date().toISOString() } } });
  }
  return { sent: rows.length, written: await save(col, rows) };
}

// ---------- requests filed in the HRIS -> Jotform, and the HRIS status in Jotform (user, 2026-12-17) ----------
// A request filed on My Page (source "hris") is copied to its Jotform form. Submissions made through the API send no emails
// and normally do not start the approval workflow, so the decision is shown in the form's hidden "HRIS Status" field. "HRIS Ref" holds the
// HRIS record's id, so the import skips the copy. Overtime filed in Jotform gets the status too: its approval step there
// needs a signature, so it is never completed from the HRIS. Attachments stay in the HRIS.
// The workflows of every form but Overtime also start when a submission is edited, so a copy there is never edited: a new copy
// with the new status is added and the old copy, which only this sync made, is deleted.
// jotformCopy on the record: {submissionId, formId, at, tries, status, error}
const COPY_FROM = "2026-12-17", MAX_COPY = 10, MAX_STATUS = 20;
type Col = "leaves" | "permits" | "overtime" | "trips" | "purchases" | "withdrawals";
const FORM_OF: Record<Col, string> = { leaves: LEAVE_FORM, permits: PERMIT_FORM, overtime: OT_FORM, trips: TRIP_FORM, purchases: PURCHASE_FORM, withdrawals: WITHDRAW_FORM };
const JF_LEAVE: Record<string, string> = { "Solo Parent": "Solo Parents Leave", "Leave Without Pay": "Leave Without Pay" };
async function jfPost(path: string, form?: [string, string][]) {
  const r = await fetch(`${JF}${path}`, {
    method: form ? "POST" : "GET",
    headers: { APIKEY: env("JOTFORM_WRITE_KEY"), ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || j?.responseCode !== 200) throw new Error(`${r.status} ${j?.message ?? ""}`.trim());
  return j.content as Doc;
}
async function hiddenFields(form: string) {
  const q = Object.values(await jfPost(`/form/${form}/questions`)) as Doc[];
  const id = (n: string) => s(q.find((x) => x.name === n)?.qid);
  if (!id("hrisStatus") || !id("hrisRef")) throw new Error("the form has no HRIS Status / HRIS Ref field");
  return { status: id("hrisStatus"), ref: id("hrisRef") };
}
const phDay = (t: unknown) => { const u = Date.parse(s(t)); return u ? iso(new Date(u + 8 * 36e5)) : ""; };
function statusText(col: Col, d: Doc) {
  const office = col === "trips" || col === "purchases", one = col === "withdrawals" ? "the Custodian" : "HR", day = phDay(d.decidedAt), n = d.source === "hris" ? (d.attachments ?? []).length : 0;
  const hr = !!d.hrApproval || (d.jotformDecision?.steps ?? []).some((x: Doc) => x.outcome === "Approved");
  const pay = col === "leaves" && d.pay ? (d.pay === "with" ? `With pay (${d.payDays ?? d.days} of ${d.days} day/s)` : "Without pay") : "";
  return [
    d.status === "Approved" || d.status === "Declined" ? `${d.status.toUpperCase()} in HRIS${day ? ` on ${day}` : ""}` : office ? "PENDING - waiting for the Owner" : hr ? `PENDING - approved by ${one}, waiting for the Owner` : `PENDING - waiting for ${one}`,
    d.released && `Released${phDay(d.released.at) ? ` on ${phDay(d.released.at)}` : ""}${s(d.released.qty) ? `: ${s(d.released.qty)}` : ""}`,
    d.status !== "Declined" && pay, d.status !== "Pending" && s(d.remarks) && `Remarks: ${s(d.remarks)}`, n && `${n} attachment/s in the HRIS`,
  ].filter(Boolean).join(" | ").slice(0, 900);
}
// the form's fields, as [question id or id][part], value]
function answersOf(col: Col, d: Doc, e: Doc, leaves: Doc[]) {
  const f: [string, string][] = [], put = (q: string, v: unknown) => { if (s(v)) f.push([`submission${q}`, s(v)]); };
  const day = (q: number, v: unknown) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s(v)); if (m) { put(`[${q}][month]`, m[2]); put(`[${q}][day]`, m[3]); put(`[${q}][year]`, m[1]); } };
  const person = (q: number, mid = true) => { put(`[${q}][first]`, mid ? e.firstName : [e.firstName, e.middleName].map(s).filter(Boolean).join(" ")); if (mid) { put(`[${q}][middle]`, e.middleName); put(`[${q}][suffix]`, e.suffix); } put(`[${q}][last]`, mid ? e.lastName : [e.lastName, e.suffix].map(s).filter(Boolean).join(" ")); };
  if (col === "leaves") {
    const part = d.type === "Half Day" || d.type === "Undertime";
    person(15); put("[28]", e.email); put("[20]", e.empNo); day(19, e.hireDate); put("[5]", d.client); put("[8]", JF_LEAVE[d.type] ?? `${d.type} Leave`);
    day(9, d.from); day(10, part ? d.from : nextWorkday(d.to)); put("[21]", d.days); put("[24]", d.reason);
  } else if (col === "permits") {
    const l = leaves.find((x) => x.id === d.leaveId);
    put("[28]", l?.jotform?.submissionId ?? l?.jotformCopy?.submissionId); put("[26]", e.email); day(7, phDay(d.filedAt)); person(10); put("[11]", e.empNo);
    put("[29]", d.client); put("[15]", d.leaveDays); day(17, d.leaveFrom); day(18, d.leaveTo);
  } else if (col === "overtime") {
    person(2, false); put("[9]", e.empNo); put("[8]", e.email); put("[3]", d.department || d.client); day(4, d.date); put("[5]", d.hours); put("[6]", d.reason);
  } else if (col === "trips") {
    put("[3]", e.email); day(4, d.dateFilled); day(21, d.date); const m = /^(\d{1,2}):(\d{2}) ?([AP]M)$/i.exec(s(d.time));
    if (m) { put("[22][hourSelect]", m[1]); put("[22][minuteSelect]", m[2]); put("[22][ampm]", m[3].toUpperCase()); }
    put("[10]", d.vehicle); put("[11]", d.plate); put("[12]", d.mileage); person(13, false); put("[14]", d.passengers); put("[17]", d.purpose); put("[18]", d.destination);
  } else if (col === "withdrawals") {
    put("[3]", e.email); person(4, false);
    (d.items ?? []).forEach((x: Doc, i: number) => [x.item, x.qty, x.purpose].forEach((v, k) => f.push([`submission[9][${i}][${k}]`, s(v)])));
  } else {
    day(3, d.date); person(6, false); put("[7]", e.email);
    (d.items ?? []).forEach((x: Doc, i: number) => [x.item, x.qty, x.unit, x.price, x.purpose].forEach((v, k) => f.push([`submission[10][${i}][${k}]`, s(v)])));
    put("[11]", d.totalQty); put("[12]", d.total);
  }
  return f;
}
async function copyToJotform(col: Col, emps: Map<string, Doc>) {
  if (!env("JOTFORM_WRITE_KEY")) return { skipped: "no JOTFORM_WRITE_KEY" };
  const all = await docs(col), form = FORM_OF[col], now = Date.now(), out = { copied: 0, statuses: 0, errors: [] as string[] };
  // sync.jotform is sent back unchanged: the upsert rewrites it on decided records
  const keep = async (d: Doc, c: Doc) => {
    // every copy ever made of a withdrawal, so the Stock Room Inventory sheet can tell them from real requests
    if (col === "withdrawals") c = { ...c, ids: [...new Set([...(d.jotformCopy?.ids ?? []), d.jotformCopy?.submissionId, c.submissionId].filter(Boolean))] };
    d.jotformCopy = c; await save(col, [{ id: d.id, sync: d.jotform ? { jotform: d.jotform } : {}, set: { jotformCopy: c } }]);
  };
  const todo = all.filter((d) => {
    const c = d.jotformCopy;
    // a copy is tried again only after 4 minutes, so two runs at the same time do not send it twice
    return d.source === "hris" && s(d.filedAt) >= COPY_FROM && emps.has(d.employeeId) && !c?.submissionId && (copies.has(d.id) || (c?.tries ?? 0) < 5 && now - (Date.parse(s(c?.at)) || 0) > 24e4);
  }).slice(0, MAX_COPY);
  // replaced copies: deleted only when the submission carries this record's id
  const dropOld = async () => {
    for (const d of all.filter((x) => x.jotformCopy?.old?.length && x.jotformCopy?.submissionId).slice(0, MAX_STATUS)) {
      const left: string[] = [];
      for (const sid of d.jotformCopy.old as string[]) {
        try {
          const x = await jfPost(`/submission/${sid}`);
          const ref = s((Object.values(x?.answers ?? {}) as Doc[]).find((a) => a?.name === "hrisRef")?.answer);
          if (x?.status !== "ACTIVE" || ref !== d.id || sid === d.jotformCopy.submissionId) continue;
          const r = await fetch(`${JF}/submission/${sid}`, { method: "DELETE", headers: { APIKEY: env("JOTFORM_WRITE_KEY") } });
          if (!r.ok) left.push(sid);
        } catch { left.push(sid); }
      }
      const { old: _, ...c } = d.jotformCopy;
      await keep(d, left.length ? { ...c, old: left } : c);
    }
  };
  const stale = () => all.filter((d) => (d.source === "hris" ? d.jotformCopy?.submissionId : col === "overtime" && d.jotform?.submissionId) && d.jotformCopy?.status !== statusText(col, d) &&
    !((d.jotformCopy?.statusTries ?? 0) >= 3 && d.jotformCopy?.statusFor === statusText(col, d)));
  if (!todo.length && !stale().length) { await dropOld(); return out; }
  const q = await hiddenFields(form), leaves = col === "permits" ? await docs("leaves") : [];
  for (const d of todo) {
    const found = copies.get(d.id); // sent on an earlier run whose result was not saved
    if (found) { await keep(d, { submissionId: found, formId: form, at: new Date().toISOString() }); continue; }
    const c: Doc = { formId: form, at: new Date().toISOString(), tries: (d.jotformCopy?.tries ?? 0) + 1 };
    await keep(d, c);
    try {
      const status = statusText(col, d);
      const x = await jfPost(`/form/${form}/submissions`, [...answersOf(col, d, emps.get(d.employeeId)!, leaves), [`submission[${q.status}]`, status], [`submission[${q.ref}]`, d.id]]);
      if (!s(x?.submissionID)) throw new Error("no submission id");
      await keep(d, { ...c, submissionId: s(x.submissionID), status });
      out.copied++;
    } catch (e) {
      out.errors.push(`${d.id}: ${String((e as Error)?.message ?? e)}`);
    }
  }
  for (const d of stale().slice(0, MAX_STATUS)) {
    const status = statusText(col, d), sid = d.source === "hris" ? d.jotformCopy.submissionId : d.jotform.submissionId, c: Doc = { ...(d.jotformCopy ?? {}), submissionId: sid, formId: form };
    try {
      if (d.source === "hris" && col !== "overtime") {
        const e = emps.get(d.employeeId);
        if (!e) continue;
        const x = await jfPost(`/form/${form}/submissions`, [...answersOf(col, d, e, leaves), [`submission[${q.status}]`, status], [`submission[${q.ref}]`, d.id]]);
        if (!s(x?.submissionID)) throw new Error("no submission id");
        delete c.statusTries; delete c.statusFor;
        await keep(d, { ...c, submissionId: s(x.submissionID), status, old: [...(c.old ?? []), sid] });
        out.statuses++;
        continue;
      }
      await jfPost(`/submission/${sid}`, [[`submission[${q.status}]`, status]]);
      delete c.statusTries; delete c.statusFor;
      await keep(d, { ...c, status });
      out.statuses++;
    } catch (e) {
      out.errors.push(`${d.id}: ${String((e as Error)?.message ?? e)}`);
      await keep(d, { ...c, statusFor: status, statusTries: (c.statusFor === status ? c.statusTries ?? 0 : 0) + 1 });
    }
  }
  await dropOld();
  return out;
}

// ---------- trip tickets and purchase requisitions (user, 2026-12-15) ----------
// Approved by the Owner only (gladness311), in the HRIS or in Jotform. Completing the Approval step makes Jotform send its own
// email to the address on the form (the driver / the requestor), so the HRIS sends none. An approved trip ticket's workflow
// stays ACTIVE (the Daily Logistics Report form comes next), so the decision is read from the approval step itself.
const num = (v: unknown) => Number(s(v).replace(/[^\d.]/g, "")) || 0;
const clock = (a: A, q: string) => {
  const v = a[q]?.answer as Record<string, string> | undefined;
  return v && typeof v === "object" ? hhmm(s(v.hourSelect), s(v.minuteSelect), s(v.ampm)) : s(v);
};
async function syncOffice(col: "trips" | "purchases" | "withdrawals", full: boolean, match: ReturnType<typeof matcher>, stored: Map<string, Doc>) {
  const trip = col === "trips", wd = col === "withdrawals", form = trip ? TRIP_FORM : wd ? WITHDRAW_FORM : PURCHASE_FORM;
  const subs = (await withRetries(form, await sinceFor("hris_jotform_last_created", { col }, full), stored)).filter((x) => !wd || x.created_at >= WITHDRAW_FROM);
  const rows = [];
  for (const x of subs) {
    const a = x.answers ?? {}, id = `jf-${x.id}`, prev = stored.get(id), n = parts(a, trip ? "13" : wd ? "4" : "6"), e = match("", n);
    const jotform = {
      submissionId: x.id, formId: form, createdAt: x.created_at, updatedAt: x.updated_at,
      name: [n.first, n.middle, n.last, n.suffix].filter(Boolean).join(" "), firstName: n.first, lastName: n.last, email: txt(a, trip || wd ? "3" : "7"),
    };
    let sync: Doc;
    if (trip) {
      sync = { date: date(a, "21") || date(a, "4"), time: clock(a, "22"), dateFilled: date(a, "4"), vehicle: txt(a, "10"), plate: txt(a, "11"), mileage: txt(a, "12"),
        passengers: txt(a, "14"), purpose: txt(a, "17"), destination: txt(a, "18"), jotform };
    } else {
      const raw = a[wd ? "9" : "10"]?.answer, list = (Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : []) as unknown[];
      const items = list.map((r) => (Array.isArray(r) ? r : r && typeof r === "object" ? Object.values(r) : []).map(s))
        .filter((r) => r.some(Boolean)).map((r) => (wd ? { item: r[0] ?? "", qty: r[1] ?? "", purpose: r[2] ?? "" } : { item: r[0] ?? "", qty: r[1] ?? "", unit: r[2] ?? "", price: r[3] ?? "", purpose: r[4] ?? "" }));
      sync = wd ? { date: phDay(isoAt(x.created_at)), items, jotform } : { date: date(a, "3"), items, totalQty: num(txt(a, "11")), total: num(txt(a, "12")), jotform };
    }
    const fill = e ? { employeeId: e.id } : {};
    const att = trip || wd ? await files(urls(a, wd ? "10" : "19"), prev?.attachments) : null;
    if (!prev) rows.push({ id, data: { source: "jotform", kind: trip ? "trip" : wd ? "withdrawal" : "purchase", employeeId: "", ...fill, ...sync, ...(trip || wd ? { attachments: att } : {}), status: "Pending", filedAt: isoAt(x.created_at) }, sync, fill });
    else rows.push({ id, sync, fill, ...(att ? { set: { attachments: att } } : {}) });
  }
  return { fetched: subs.length, written: await save(col, rows) };
}
// Withdrawals: the custodian's "Approval", the Owner's "Approve & Sign", then the custodian's "Task" (releasing the items).
// One approval = waiting for the Owner, two = approved, any denial = declined. The Owner's step needs a signature, so the HRIS
// never completes it; an approval given in the HRIS stays the HRIS record's status.
async function syncWithdrawalDecisions() {
  const open = (await docs("withdrawals")).filter((d) => d.source === "jotform" && d.jotform?.submissionId && (d.status === "Pending" || (d.status === "Approved" && !d.released)));
  const rows: { id: string; sync: Doc; set?: Doc }[] = [];
  for (let i = 0; i < open.length; i += 8) {
    const part = open.slice(i, i + 8), ws = await Promise.all(part.map((d) => instance(d.jotform.submissionId)));
    ws.forEach((w, k) => {
      if (!w) return;
      const d = part[k], st = steps(w), last = st.at(-1), sync: Doc = { jotform: d.jotform };
      let status = d.status;
      if (d.status === "Pending" && last) {
        status = last.outcome !== "Approved" ? "Declined" : st.filter((x) => x.outcome === "Approved").length >= 2 ? "Approved" : "Pending";
        sync.jotformDecision = { outcome: status === "Pending" ? "" : status, steps: st };
        if (status !== "Pending") Object.assign(sync, { status, remarks: last.comment, decidedAt: last.at, decidedBy: "", decidedVia: "jotform" });
      }
      const task = (w.taskList ?? []).find((t: Doc) => s(t.properties?.taskName) === "Task" && t.status === "COMPLETED");
      const released = task && status === "Approved" ? { at: task.updated_at ? isoAt(task.updated_at) : new Date().toISOString(), by: "", via: "jotform", qty: "", remarks: s(task.properties?.comment) } : null;
      const news = sync.jotformDecision && JSON.stringify(sync.jotformDecision) !== JSON.stringify(d.jotformDecision ?? null);
      if (released || news) rows.push({ id: d.id, sync, ...(released ? { set: { released } } : {}) });
    });
  }
  return { checked: open.length, decided: rows.filter((r) => r.sync.status).length, written: await save("withdrawals", rows) };
}
// Waiting requests older than 2 days are checked once an hour (and on REFRESH), to keep the number of Jotform calls down.
async function syncOfficeDecisions(col: "trips" | "purchases", everything: boolean) {
  const recent = new Date(Date.now() - 2 * 864e5).toISOString(), all = everything || new Date().getUTCMinutes() < 5;
  const open = (await docs(col)).filter((d) => d.status === "Pending" && d.jotform?.submissionId && (all || s(d.filedAt) > recent));
  const rows = [];
  for (let i = 0; i < open.length; i += 8) {
    const part = open.slice(i, i + 8);
    // Jotform sometimes fails to answer once: ask again before leaving it for the next run
    const ws = await Promise.all(part.map(async (d) => (await instance(d.jotform.submissionId)) ?? (await instance(d.jotform.submissionId))));
    ws.forEach((w, k) => {
      const st = w ? steps(w) : [], last = st.at(-1);
      if (!last) return;
      const status = last.outcome === "Approved" ? "Approved" : "Declined";
      rows.push({ id: part[k].id, sync: { status, jotformDecision: { outcome: status, steps: st }, remarks: last.comment, decidedAt: last.at, decidedBy: "", decidedVia: "jotform", jotform: part[k].jotform } });
    });
  }
  return { checked: open.length, decided: rows.length, written: await save(col, rows) };
}

async function syncApplicants(full: boolean) {
  const subs = await fetchSubs(FORM_ID, await sinceFor("hris_applicants_last_created", {}, full));
  const rows = subs.map((x) => ({
    id: `jf-${x.id}`,
    form: toForm(x.answers ?? {}),
    meta: { submissionId: x.id, formId: FORM_ID, createdAt: x.created_at, updatedAt: x.updated_at },
  }));
  let written = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const { data, error } = await sb.rpc("hris_upsert_applicants", { rows: rows.slice(i, i + 500) });
    if (error) throw new Error(error.message);
    written += Number(data ?? 0);
  }
  return { fetched: subs.length, written };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (!(await allowed(req))) return json({ error: "not allowed" }, 401);

  const body = await req.json().catch(() => ({}));
  const full = body?.full === true;
  // only: "applicants" or "requests" (leaves, permits and overtime); left out = everything
  const only = s(body?.only);
  copied = 0;
  copies.clear();
  const out: Record<string, unknown> = { ok: true, mode: full ? "full" : "incremental" };
  try {
    if (only !== "requests") out.applicants = await syncApplicants(full);
    if (only !== "applicants") {
      const [emps, leaves, permits, overtime] = await Promise.all([docs("employees"), docs("leaves"), docs("permits"), docs("overtime")]);
      const match = matcher(emps);
      out.leaves = await syncLeaves(full, match, new Map(leaves.map((l) => [l.id, l])));
      out.permits = await syncPermits(full, match, new Map(permits.map((p) => [p.id, p])), await docs("leaves"));
      out.overtime = await syncOvertime(full, match, new Map(overtime.map((o) => [o.id, o])), emps);
      const byId = new Map(emps.map((e) => [e.id, e]));
      out.leaveDecisions = await syncDecisions("leaves", byId);
      out.permitDecisions = await syncDecisions("permits", byId);
      out.overtimeDecisions = await syncDecisions("overtime", byId);
      out.leavePush = await pushDecisions("leaves");
      out.permitPush = await pushDecisions("permits");
      out.overtimePush = await pushDecisions("overtime");
      // on their own, so a problem here does not stop the requests above
      for (const col of ["trips", "purchases"] as const) {
        try {
          out[col] = await syncOffice(col, full, match, new Map((await docs(col)).map((d) => [d.id, d])));
          out[`${col}Decisions`] = await syncOfficeDecisions(col, full || only === "requests");
          out[`${col}Push`] = await pushDecisions(col);
        } catch (e) {
          out[`${col}Error`] = String((e as Error)?.message ?? e);
        }
      }
      try {
        out.withdrawals = await syncOffice("withdrawals", full, match, new Map((await docs("withdrawals")).map((d) => [d.id, d])));
        out.withdrawalsDecisions = await syncWithdrawalDecisions();
        out.withdrawalsPush = await pushDecisions("withdrawals");
      } catch (e) {
        out.withdrawalsError = String((e as Error)?.message ?? e);
      }
      for (const col of ["leaves", "permits", "overtime", "trips", "purchases", "withdrawals"] as const) {
        try {
          out[`${col}Copy`] = await copyToJotform(col, byId);
        } catch (e) {
          out[`${col}CopyError`] = String((e as Error)?.message ?? e);
        }
      }
    }
  } catch (e) {
    return json({ ...out, ok: false, error: String((e as Error)?.message ?? e) }, 502);
  }
  // the applicants button reports how many applications changed
  out.written = (out.applicants as { written?: number } | undefined)?.written ?? 0;
  return json(out);
});
