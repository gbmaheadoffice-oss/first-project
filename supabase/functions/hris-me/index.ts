// Employee page (/employee/). Deployed employees sign in with their Employee ID and a password HR gives them.
// Their accounts (app_metadata.hris_role = "employee", employee_id = 201 record id) cannot read the HRIS
// tables at all (see supabase/sql/employee_portal.sql); this function returns only their own records.
//   who      (no sign-in needed) Employee ID -> the sign-in email of that employee's account
//   me       the employee's own name/position/site, leaves, permits to work, overtime and memos
//   ack      the employee acknowledges receipt of a memo addressed to them
//   file     My Page in the HRIS: an office staff account linked to its 201 file files a request of its own
//   fileurl  a short-lived link to one of the caller's own files
// Office staff accounts (admin, staff, viewer, or "self" = My Page only) use me, ack, file and fileurl when an HRIS admin
// linked them to their 201 file (employee_id) in Settings; self_file lists the requests they may file.
//   password the employee sets a new password (required on first sign-in and after HR resets it)
import { createClient } from "npm:@supabase/supabase-js@2.50.0";

const env = (k: string) => Deno.env.get(k) ?? "";
const sb = createClient(env("SUPABASE_URL"), env("HRIS_SECRET_KEY"), { auth: { persistSession: false } });
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const s = (v: unknown) => (v == null ? "" : String(v).trim());
// deno-lint-ignore no-explicit-any
type Doc = Record<string, any>;

const OFFICE = "Head Office";
const deptKey = (d: unknown) => s(d).toLowerCase().replace(/\s+/g, " ");
const FORMS = {
  leave: "https://form.jotform.com/261329099923466",
  permit: "https://form.jotform.com/261331432840448",
  overtime: "https://form.jotform.com/263009342008044",
};

async function docs(col: string, filter?: [string, string]): Promise<Doc[]> {
  const out: Doc[] = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from("hris_docs").select("data").eq("collection", col);
    if (filter) q = q.eq(`data->>${filter[0]}`, filter[1]);
    const { data, error } = await q.order("id").range(from, from + 999);
    if (error) throw error;
    out.push(...data.map((r) => r.data as Doc));
    if (data.length < 1000) break;
  }
  return out;
}
async function doc(col: string, id: string): Promise<Doc | null> {
  const { data } = await sb.from("hris_docs").select("data").eq("collection", col).eq("id", id).maybeSingle();
  return (data?.data as Doc) ?? null;
}
const fullName = (e: Doc) => [s(e.firstName), s(e.middleName) ? s(e.middleName)[0] + "." : "", s(e.lastName), s(e.suffix)].filter(Boolean).join(" ");

// same recipients as memoFor in the HRIS: people picked one by one (toIds), or a group without those removed from it (exclude)
const isFor = (m: Doc, e: Doc) => {
  const office = e.client === OFFICE;
  if (m.toType === "custom") return (m.toIds ?? []).includes(e.id);
  if (m.toType !== "employee" && (m.exclude ?? []).includes(e.id)) return false;
  return (m.toType === "employee" && m.toValue === e.id) || m.toType === "all" || (m.toType === "solo" && !!e.soloParent) ||
    (m.toType === "deployed" && !office) || (m.toType === "office" && office) ||
    (m.toType === "department" && office && deptKey(m.toValue) === deptKey(e.department)) ||
    (m.toType === "client" && !!e.client && m.toValue === e.client);
};
const memoTo = (m: Doc, e: Doc) => ({
  office: "All GBMA Office Staff", deployed: "All Deployed Employees", all: "All Employees", solo: "All Solo Parent Employees",
  client: `All staff deployed at ${s(m.toValue)}`, department: `${s(m.toValue)} Department`,
}[s(m.toType)] ?? fullName(e));
const memoView = (m: Doc, e: Doc) => ({
  id: m.id, no: s(m.no), type: s(m.type), cat: s(m.cat), subject: s(m.subject), issuedOn: s(m.issuedOn), from: s(m.from),
  to: memoTo(m, e), body: s(m.text) ? "" : s(m.body), text: s(m.text), responseDue: m.type === "Notice to Explain" ? s(m.responseDue) : "",
  holiday: m.event && m.event.date ? { date: s(m.event.date), name: s(m.event.name), kind: s(m.event.kind) } : null,
  ackAt: m.toType === "employee" ? s(m.ackAt) : s(m.acks?.[e.id]),
});

// ---------- My Page ----------
const KINDS = ["leaves", "overtime", "permits", "trips", "purchases", "withdrawals"];
const STAFF = ["admin", "staff", "viewer", "self"];
const isStaff = (u: Doc) => STAFF.includes(s(u.app_metadata?.hris_role) || "staff");
const mayFile = (u: Doc): string[] => isStaff(u) && Array.isArray(u.app_metadata?.self_file) ? KINDS.filter((k) => u.app_metadata.self_file.includes(k)) : [];
const LEAVE_TYPES = ["Vacation", "Sick", "Emergency", "Personal", "Half Day", "Undertime", "Bereavement", "Maternity", "Paternity", "Solo Parent", "Leave Without Pay"];
// the person's own 201 file. Left out: evaluations, HR's notes and the full bank account number
const PROFILE = ["id", "empNo", "biometricId", "firstName", "middleName", "lastName", "suffix", "gender", "birthDate", "birthPlace", "civilStatus", "nationality", "religion",
  "mobile", "email", "address", "permanentAddress", "dependents", "education", "school", "course", "client", "site", "position", "department", "status", "employmentType", "hireDate",
  "regularizedOn", "shiftStart", "shiftEnd", "restDay", "supervisorName", "probContractNo", "regContractNo", "companyOrientation", "clientOrientation", "dailySalary", "monthlySalary",
  "allowance", "allowanceNote", "sss", "tin", "philhealth", "pagibig", "hdmfTracking", "emergencyName", "emergencyPhone", "emergencyRelation", "medicalDate", "medicalClinic",
  "medicalResult", "soloParent", "soloParentId", "soloParentValidUntil", "pwd", "pwdType", "pwdId", "pwdValidUntil", "docs"];
// deno-lint-ignore no-explicit-any
const fileView = (f: any) => ({ id: s(f.id), name: s(f.name), type: s(f.type), size: Number(f.size) || 0, at: s(f.at) });
function profile(e: Doc) {
  const out: Doc = Object.fromEntries(PROFILE.filter((k) => e[k] !== undefined).map((k) => [k, e[k]]));
  out.files = Object.fromEntries(Object.entries(e.files ?? {}).map(([k, l]) => [k, (Array.isArray(l) ? l : []).filter((f) => f?.id).map(fileView)]));
  if (e.bank?.accountNo) out.bankLast4 = s(e.bank.accountNo).slice(-4);
  return out;
}
class Bad extends Error {}
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const day = (v: unknown, label: string) => {
  const d = s(v), t = new Date(d + "T00:00:00Z");
  if (!DAY.test(d) || isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== d) throw new Bad(`${label}: choose a date.`);
  return d;
};
const text = (v: unknown, label: string, max = 1000, req = true) => {
  const x = s(v);
  if (req && !x) throw new Bad(`${label} is required.`);
  if (x.length > max) throw new Bad(`${label} is too long (up to ${max} characters).`);
  return x;
};
const addDay = (d: string, n: number) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const workdays = (a: string, b: string) => { let n = 0; for (let d = a; d <= b; d = addDay(d, 1)) if (new Date(d + "T00:00:00Z").getUTCDay()) n++; return n; };
const manila = () => new Date(Date.now() + 8 * 36e5).toISOString().slice(0, 10);
const MAX_FILE = 5 * 1048576, MIMES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
// deno-lint-ignore no-explicit-any
function readFiles(list: any) {
  const l = Array.isArray(list) ? list : [];
  if (l.length > 3) throw new Bad("Attach up to 3 files.");
  return l.map((f) => {
    const name = s(f?.name).slice(0, 140) || "file", type = s(f?.type), data = String(f?.data ?? "");
    if (!MIMES.includes(type)) throw new Bad(`${name}: attach a PDF, JPG or PNG file.`);
    if (data.length > MAX_FILE * 1.4) throw new Bad(`${name} is over 5 MB.`);
    let bytes: Uint8Array;
    try { bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0)); } catch { throw new Bad(`${name} could not be read. Attach it again.`); }
    if (!bytes.length || bytes.length > MAX_FILE) throw new Bad(`${name} is empty or over 5 MB.`);
    return { name, type, bytes };
  });
}
// checks the request and returns the record, in the same shape as HR's own forms and the Jotform sync
async function request(kind: string, x: Doc, e: Doc, own: Doc[]): Promise<Doc> {
  const base = { employeeId: e.id, client: s(e.client), site: s(e.site) };
  if (kind === "leaves") {
    const type = s(x.type), part = type === "Half Day" || type === "Undertime";
    if (!LEAVE_TYPES.includes(type)) throw new Bad("Choose a leave type.");
    const from = day(x.from, "From"), to = part ? from : day(x.to, "To");
    if (to < from) throw new Bad("The end date must be on or after the start date.");
    if (to > addDay(from, 366)) throw new Bad("A leave can cover up to one year.");
    const n = workdays(from, to);
    if (!n) throw new Bad("The selected dates only cover Sundays. Choose at least one working day.");
    const same = own.find((l) => (l.status === "Pending" || l.status === "Approved") && s(l.from) <= to && s(l.to) >= from);
    if (same) throw new Bad(`You already have a ${s(same.status).toLowerCase()} ${s(same.type)} leave on ${s(same.from)} to ${s(same.to)}.`);
    return { ...base, type, from, to, days: part ? 0.5 : n, reason: text(x.reason, "Reason") };
  }
  if (kind === "overtime") {
    const date = day(x.date, "Date of overtime"), hours = Number(x.hours);
    if (!(hours >= 0.5 && hours <= 24)) throw new Bad("Hours: enter 0.5 to 24.");
    if (own.some((o) => (o.status === "Pending" || o.status === "Approved") && o.date === date)) throw new Bad("You already have an overtime request for that date.");
    return { ...base, date, hours: Math.round(hours * 100) / 100, department: s(e.department), reason: text(x.reason, "Reason") };
  }
  if (kind === "permits") {
    const l = await doc("leaves", s(x.leaveId));
    if (!l || l.employeeId !== e.id || l.status === "Declined") throw new Bad("Choose the leave you are returning from.");
    if (own.some((p) => p.leaveId === l.id && p.status !== "Declined")) throw new Bad("You already have a permit to work for that leave.");
    const returnDate = day(x.returnDate, "Date returning to work");
    if (returnDate < s(l.from)) throw new Bad("The return date is before the leave.");
    const t = manila(), y = t.slice(0, 4);
    const top = (await docs("permits")).reduce((m, p) => { const r = /^PTW(\d{4})-\d{2}-(\d{4})$/.exec(s(p.no)); return r && r[1] === y ? Math.max(m, +r[2]) : m; }, 0);
    return { ...base, no: `PTW${y}-${t.slice(5, 7)}-${String(top + 1).padStart(4, "0")}`, leaveId: l.id, leaveType: s(l.type), leaveFrom: s(l.from), leaveTo: s(l.to), leaveDays: l.days ?? null, returnDate, note: text(x.note, "Note", 1000, false) };
  }
  if (kind === "trips") {
    const m = /^(\d{2}):(\d{2})$/.exec(s(x.time));
    if (!m) throw new Bad("Enter the time of departure.");
    return { ...base, kind: "trip", date: day(x.date, "Date of departure"), time: `${+m[1] % 12 || 12}:${m[2]} ${+m[1] < 12 ? "AM" : "PM"}`, dateFilled: manila(),
      vehicle: text(x.vehicle, "Vehicle", 120), plate: text(x.plate, "Plate number", 40, false), mileage: text(x.mileage, "Mileage", 40, false),
      passengers: text(x.passengers, "Passengers", 400, false), destination: text(x.destination, "Destination", 400), purpose: text(x.purpose, "Purpose") };
  }
  if (kind === "withdrawals") {
    // the Jotform form has 10 lines
    const list = (Array.isArray(x.items) ? x.items : []).filter((i: Doc) => i && (s(i.item) || s(i.qty) || s(i.purpose)));
    if (!list.length) throw new Bad("Add at least one item.");
    if (list.length > 10) throw new Bad("Up to 10 items in one withdrawal. File another one for the rest.");
    return { ...base, kind: "withdrawal", date: manila(), items: list.map((i: Doc) => { const item = text(i.item, "Item name", 200); return { item, qty: text(i.qty, `${item}: quantity`, 60), purpose: text(i.purpose, "Remarks", 300, false) }; }) };
  }
  const items = (Array.isArray(x.items) ? x.items : []).slice(0, 50).filter((i: Doc) => i && (s(i.item) || s(i.qty) || s(i.price))).map((i: Doc) => {
    const item = text(i.item, "Item name", 200), qty = Number(i.qty), price = Number(i.price || 0);
    if (!(qty > 0)) throw new Bad(`${item}: enter the quantity.`);
    if (!(price >= 0)) throw new Bad(`${item}: the unit price is not a number.`);
    return { item, qty: String(qty), unit: text(i.unit, "Unit", 40, false), price: String(price), purpose: text(i.purpose, "Purpose", 300, false) };
  });
  if (!items.length) throw new Bad("Add at least one item.");
  const sum = (f: (i: Doc) => number) => Math.round(items.reduce((t: number, i: Doc) => t + f(i), 0) * 100) / 100;
  return { ...base, kind: "purchase", date: manila(), items, totalQty: sum((i) => +i.qty), total: sum((i) => +i.qty * +i.price) };
}

// the employee's account, read fresh so a turned-off or changed account takes effect at once
async function caller(req: Request) {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return null;
  const { data: me } = await sb.auth.getUser(jwt);
  if (!me?.user) return null;
  const { data: fresh } = await sb.auth.admin.getUserById(me.user.id);
  const u = fresh?.user;
  if (!u || (u.app_metadata?.hris_role !== "employee" && !isStaff(u)) || !s(u.app_metadata?.employee_id)) return null;
  if (u.banned_until && new Date(u.banned_until) > new Date()) return null;
  return u;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const b = await req.json().catch(() => ({}));
  const action = s(b.action);
  try {
    if (action === "who") {
      const no = s(b.empNo).toLowerCase();
      if (!no) return json({ error: "Enter your Employee ID." }, 400);
      const { data } = await sb.from("hris_docs").select("id,data").eq("collection", "employees").ilike("data->>empNo", no.replace(/[%_\\]/g, "\\$&"));
      const e = (data ?? []).find((r) => s(r.data?.empNo).toLowerCase() === no);
      // the same answer whether the ID is unknown or has no account, so IDs cannot be tested one by one
      if (!e) return json({ email: null });
      const { data: rows } = await sb.rpc("hris_employee_login_email", { emp_id: e.id });
      return json({ email: rows ?? null });
    }

    const u = await caller(req);
    if (!u) return json({ error: "Please sign in again." }, 401);
    const empId = s(u.app_metadata.employee_id);
    const e = await doc("employees", empId);
    if (!e) return json({ error: "Your 201 file was not found. Please contact HR." }, 404);

    if (action === "file") {
      const kind = s(b.kind);
      if (!mayFile(u).includes(kind)) return json({ error: "Your account may not file this request. Ask your HRIS admin." }, 403);
      if (s(e.status) && s(e.status) !== "Active") return json({ error: "Your 201 file is not active. Please contact HR." }, 403);
      const data = await request(kind, b.data ?? {}, e, await docs(kind, ["employeeId", empId]));
      const att: Doc[] = [], at = new Date().toISOString();
      if (kind !== "overtime" && kind !== "purchases") {
        for (const f of readFiles(b.files)) {
          const id = crypto.randomUUID().replace(/-/g, "");
          const { error } = await sb.storage.from("hris-files").upload(id, f.bytes, { contentType: f.type, upsert: false });
          if (error) throw error;
          att.push({ id, name: f.name, type: f.type, size: f.bytes.length, at });
        }
        data.attachments = att;
      }
      const id = crypto.randomUUID();
      const { error } = await sb.from("hris_docs").insert({ collection: kind, id, updated_at: at, data: { id, ...data, source: "hris", filedBy: u.id, status: "Pending", filedAt: at } });
      if (error) throw error;
      return json({ ok: true, id });
    }

    if (action === "fileurl") {
      const want = s(b.id);
      const mine = [...Object.values(e.files ?? {}).flat() as Doc[]];
      if (!mine.some((f) => f?.id === want)) {
        const rows = (await Promise.all(["leaves", "permits", "trips", "withdrawals"].map((k) => docs(k, ["employeeId", empId])))).flat();
        if (!want || !rows.some((r) => (r.attachments ?? []).some((f: Doc) => f?.id === want))) return json({ error: "File not found." }, 404);
      }
      const { data, error } = await sb.storage.from("hris-files").createSignedUrl(want, 600);
      if (error) throw error;
      return json({ url: data.signedUrl });
    }

    if (action === "password") {
      if (isStaff(u)) return json({ error: "Change your password under My account." }, 400);
      const p = String(b.password ?? "");
      if (p.length < 8) return json({ error: "Use at least 8 characters." }, 400);
      const { error } = await sb.auth.admin.updateUserById(u.id, { password: p, app_metadata: { ...u.app_metadata, must_change: false } });
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }

    if (action === "ack") {
      const m = await doc("memos", s(b.id));
      if (!m || m.status === "Draft" || !isFor(m, e)) return json({ error: "Memo not found." }, 404);
      const at = new Date().toISOString();
      const nd: Doc = { ...m, updatedAt: at };
      if (m.toType === "employee") {
        if (!m.ackAt) { nd.ackAt = at; nd.ackVia = "Employee page"; if (m.status === "Open") nd.status = "Acknowledged"; }
      } else {
        nd.acks = { ...(m.acks ?? {}) };
        if (!nd.acks[empId]) nd.acks[empId] = at;
      }
      const { error } = await sb.from("hris_docs").update({ data: nd, updated_at: at }).eq("collection", "memos").eq("id", m.id);
      if (error) throw error;
      return json({ ackAt: m.toType === "employee" ? nd.ackAt : nd.acks[empId] });
    }

    if (action === "me") {
      const [lv, pm, ot, mm] = await Promise.all([
        docs("leaves", ["employeeId", empId]), docs("permits", ["employeeId", empId]),
        docs("overtime", ["employeeId", empId]), docs("memos"),
      ]);
      const staff = isStaff(u), can = mayFile(u);
      const [tr, pu, wd] = staff ? await Promise.all(["trips", "purchases", "withdrawals"].map((k) => docs(k, ["employeeId", empId]))) : [[], [], []];
      const desc = (k: string) => (a: Doc, b2: Doc) => (s(a[k]) < s(b2[k]) ? 1 : -1);
      return json({
        mustChange: u.app_metadata.must_change === true,
        employee: {
          name: fullName(e), firstName: s(e.firstName), empNo: s(e.empNo), position: s(e.position), client: s(e.client),
          site: s(e.site), department: s(e.department), hireDate: s(e.hireDate), employmentType: s(e.employmentType),
        },
        forms: FORMS,
        ...(staff ? {
          profile: profile(e), canFile: can,
          // same fields as the HRIS records, so the leave credits are computed the same way
          ownLeaves: lv.map((l) => ({ id: l.id, employeeId: empId, type: s(l.type), from: s(l.from), to: s(l.to), days: l.days ?? 0, status: s(l.status), creditDays: l.creditDays ?? null })),
          trips: tr.sort(desc("filedAt")).map((r) => ({ id: r.id, date: s(r.date), time: s(r.time), vehicle: s(r.vehicle), destination: s(r.destination), purpose: s(r.purpose), status: s(r.status), filedAt: s(r.filedAt), remarks: r.status === "Pending" ? "" : s(r.remarks) })),
          withdrawals: wd.sort(desc("filedAt")).map((r) => ({ id: r.id, date: s(r.date), items: (r.items ?? []).map((i: Doc) => [s(i.qty), s(i.item)].filter(Boolean).join(" × ")).filter(Boolean), status: s(r.status), filedAt: s(r.filedAt),
            hrOk: !!r.hrApproval || (r.jotformDecision?.steps ?? []).some((x: Doc) => x.outcome === "Approved"), released: s(r.released?.at), remarks: r.status === "Pending" ? "" : s(r.remarks) })),
          purchases: pu.sort(desc("filedAt")).map((r) => ({ id: r.id, date: s(r.date), items: (r.items ?? []).map((i: Doc) => s(i.item)).filter(Boolean), total: Number(r.total) || 0, status: s(r.status), filedAt: s(r.filedAt), remarks: r.status === "Pending" ? "" : s(r.remarks) })),
        } : {}),
        leaves: lv.sort(desc("from")).map((l) => ({
          id: l.id, type: s(l.type), from: s(l.from), to: s(l.to), days: l.days ?? null, status: s(l.status), filedAt: s(l.filedAt),
          reason: s(l.reason), remarks: l.status === "Pending" ? "" : s(l.remarks), unpaidDays: l.unpaidDays ?? null, ...(staff ? { hrOk: !!l.hrApproval } : {}),
        })),
        permits: pm.sort(desc("returnDate")).map((p) => ({
          id: p.id, no: s(p.no), returnDate: s(p.returnDate), leaveType: s(p.leaveType), leaveFrom: s(p.leaveFrom),
          leaveTo: s(p.leaveTo), status: s(p.status), filedAt: s(p.filedAt), ...(staff ? { leaveId: s(p.leaveId), hrOk: !!p.hrApproval, remarks: p.status === "Pending" ? "" : s(p.remarks) } : {}),
        })),
        overtime: ot.sort(desc("date")).map((o) => ({
          id: o.id, date: s(o.date), hours: Number(o.hours) || 0, reason: s(o.reason), status: s(o.status), filedAt: s(o.filedAt), ...(staff ? { hrOk: !!o.hrApproval, remarks: o.status === "Pending" ? "" : s(o.remarks) } : {}),
        })),
        memos: mm.filter((m) => m.status !== "Draft" && isFor(m, e)).sort(desc("issuedOn")).map((m) => memoView(m, e)),
      });
    }
    return json({ error: "Unknown action." }, 400);
  } catch (err) {
    if (err instanceof Bad) return json({ error: err.message }, 400);
    console.error(err);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
});
