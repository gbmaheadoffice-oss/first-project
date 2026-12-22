// HRIS Settings → User access. Only an HRIS admin may call this. The admin creates staff accounts (email + a
// temporary password they give the person), sets each one's access, resets passwords and turns accounts off.
// Access is kept in the account's app_metadata (users cannot change it themselves):
//   hris_role    "admin" (everything + Settings) | "staff" (may edit some part) | "viewer" (may edit nothing)
//   hris_access  per part of the HRIS: { view, edit, sites } (sites: null = all sites, or the sites allowed);
//                set for "staff"/"viewer"; the role follows from it (no Edit ticked anywhere = viewer)
//   approver     "HR" | "Owner" | ""  (preselected in the Approve/Decline window)
//   employee_id  the person's own 201 file, for My Page; self_file: the requests they may file there (hris-me)
// An account with no part ticked is "self": My Page only. The database rules give it no HRIS records at all.
// Employee page accounts (hris_role "employee", employee_id = 201 record id) are made from the employee's 201
// file with the emp_* actions; they are left out of the staff list and cannot be changed with the staff actions.
// Accounts made before this have no hris_role and count as staff with full access; the database rules read
// hris_role (viewers cannot change records), the HRIS screens apply the per-part and per-site access.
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

type Meta = Record<string, unknown>;
const ROLES = ["admin", "staff", "viewer", "self"];
const KINDS = ["leaves", "overtime", "permits", "trips", "purchases", "withdrawals"];
const APPROVERS = ["", "HR", "Owner"];
const role = (m: Meta | undefined) => (ROLES.includes(s(m?.hris_role)) ? s(m?.hris_role) : "staff");
const PARTS = ["approvals", "applicants", "employees", "leaves", "attendance", "evaluations", "comms", "da", "payroll", "trips", "purchases", "withdrawals"];
type Part = { view: boolean; edit: boolean; sites: string[] | null };
// keeps only known parts; Edit implies View; Applicants, Trip Tickets and Purchase Requisitions have no site
function cleanAccess(a: unknown): Record<string, Part> {
  const src = (a && typeof a === "object" ? a : {}) as Record<string, Record<string, unknown>>;
  return Object.fromEntries(PARTS.map((p) => {
    const x = src[p] ?? {}, edit = x.edit === true, view = edit || x.view === true;
    const sites = ["applicants", "trips", "purchases", "withdrawals"].includes(p) || !Array.isArray(x.sites) ? null : [...new Set((x.sites as unknown[]).map(s))].slice(0, 200);
    return [p, { view, edit, sites }];
  }));
}
// what an account is saved as: Admin, or the parts ticked (no Edit anywhere = viewer for the database rules)
function accessMeta(r: string, a: unknown) {
  if (r === "admin") return { hris_role: "admin", hris_access: null };
  const acc = cleanAccess(a);
  const l = Object.values(acc);
  return { hris_role: l.some((x) => x.edit) ? "staff" : l.some((x) => x.view) ? "viewer" : "self", hris_access: acc };
}
// the 201 file the account is linked to; one HRIS account per employee. Not sent (an older page still open) = unchanged
async function selfMeta(b: Meta, accountId: string): Promise<Meta | string> {
  if (b.employeeId === undefined) return {};
  const employee_id = s(b.employeeId);
  if (!employee_id) return { employee_id: null, self_file: null };
  const { data: row } = await sb.from("hris_docs").select("id").eq("collection", "employees").eq("id", employee_id).maybeSingle();
  if (!row) return "That 201 file no longer exists. Choose another employee.";
  const other = (await all()).find((u) => !isEmp(u) && u.id !== accountId && u.app_metadata?.employee_id === employee_id);
  if (other) return `That 201 file is already linked to ${other.email}.`;
  return { employee_id, self_file: KINDS.filter((k) => Array.isArray(b.selfFile) && (b.selfFile as unknown[]).includes(k)) };
}
const OFF = "876000h"; // about 100 years: the account cannot sign in

// deno-lint-ignore no-explicit-any
const view = (u: any) => ({
  id: u.id, email: u.email, name: s(u.user_metadata?.full_name), role: role(u.app_metadata), approver: s(u.app_metadata?.approver),
  access: u.app_metadata?.hris_access ?? null, employeeId: s(u.app_metadata?.employee_id), selfFile: u.app_metadata?.self_file ?? [],
  active: !u.banned_until || new Date(u.banned_until) < new Date(), lastSignIn: u.last_sign_in_at ?? null, createdAt: u.created_at,
});
async function all() {
  const out = [];
  for (let page = 1; ; page++) {
    const { data, error } = await sb.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    out.push(...data.users);
    if (data.users.length < 200) break;
  }
  return out;
}
const goodPassword = (p: string) => p.length >= 8;
// deno-lint-ignore no-explicit-any
const isEmp = (u: any) => u?.app_metadata?.hris_role === "employee";
const empEmail = (empId: string) => `emp.${empId.toLowerCase().replace(/[^a-z0-9]/g, "")}@employees.gbma.local`;
// deno-lint-ignore no-explicit-any
const empView = (u: any) => u ? ({ id: u.id, active: !u.banned_until || new Date(u.banned_until) < new Date(), lastSignIn: u.last_sign_in_at ?? null,
  createdAt: u.created_at, mustChange: u.app_metadata?.must_change === true, parts: Array.isArray(u.app_metadata?.emp_parts) ? u.app_metadata.emp_parts : null }) : null;
// what employee page accounts may see (hris-me reads them): the default for everyone in config/employeepage, or one
// employee's own list in app_metadata.emp_parts (null = the default)
const EMP_PARTS = ["memos", "leaves", "permits", "overtime", "profile", "credits", "file_leaves", "file_overtime", "file_permits", "file_purchases", "file_withdrawals"];
const cleanParts = (p: unknown) => EMP_PARTS.filter((k) => Array.isArray(p) && p.includes(k));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: me } = jwt ? await sb.auth.getUser(jwt) : { data: { user: null } };
  if (!me?.user) return json({ error: "Please sign in again." }, 401);
  // read the role fresh, not from the caller's token, so a removed admin loses access at once
  const { data: fresh } = await sb.auth.admin.getUserById(me.user.id);
  if (role(fresh?.user?.app_metadata) !== "admin") return json({ error: "Only an HRIS admin can manage user access." }, 403);

  const b = await req.json().catch(() => ({}));
  const action = s(b.action), id = s(b.id);
  // Audit trail (admins only see it): every change made here, by whom; never the passwords themselves
  const myName = s(fresh?.user?.user_metadata?.full_name) || s(me.user.email).split("@")[0];
  // deno-lint-ignore no-explicit-any
  const audit = (act: string, target: any, changes: unknown = null) => sb.from("hris_audit").insert({
    actor: me.user.id, actor_email: me.user.email, actor_name: myName, action: act, collection: "accounts", doc_id: target?.id ?? null,
    label: s(target?.user_metadata?.full_name) ? `${s(target.user_metadata.full_name)} (${s(target.email)})` : s(target?.email), changes, source: "settings",
  }).then(() => {}, () => {});
  // deno-lint-ignore no-explicit-any
  const accOf = (u: any) => ({ role: role(u?.app_metadata), access: u?.app_metadata?.hris_access ?? null, approver: s(u?.app_metadata?.approver),
    employeeId: s(u?.app_metadata?.employee_id), selfFile: u?.app_metadata?.self_file ?? [], name: s(u?.user_metadata?.full_name) });
  const diff = (a: Record<string, unknown>, z: Record<string, unknown>) => Object.fromEntries(Object.keys({ ...a, ...z })
    .filter((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(z[k] ?? null)).map((k) => [k, { from: a[k] ?? null, to: z[k] ?? null }]));
  try {
    if (action === "list") return json({ users: (await all()).filter((u) => !isEmp(u)).map(view) });
    if (action === "emppage_default") {
      const parts = cleanParts(b.parts), at = new Date().toISOString();
      const { error } = await sb.from("hris_docs").upsert({ collection: "config", id: "employeepage", data: { parts, updatedAt: at }, updated_at: at, updated_by: me.user.id });
      if (error) throw error;
      return json({ parts });
    }

    if (action.startsWith("emp_")) {
      const empId = s(b.employeeId);
      const { data: row } = await sb.from("hris_docs").select("data").eq("collection", "employees").eq("id", empId).maybeSingle();
      if (!row) return json({ error: "That 201 file no longer exists." }, 404);
      const e = row.data as Record<string, unknown>;
      const acct = (await all()).find((u) => isEmp(u) && u.app_metadata?.employee_id === empId);
      if (action === "emp_get") return json({ account: empView(acct) });
      const password = String(b.password ?? "");
      if (action === "emp_create") {
        if (acct) return json({ error: "This employee already has an account." }, 400);
        if (!goodPassword(password)) return json({ error: "The temporary password needs at least 8 characters." }, 400);
        const name = [s(e.firstName), s(e.lastName)].filter(Boolean).join(" ");
        const { data, error } = await sb.auth.admin.createUser({
          email: empEmail(empId), password, email_confirm: true, user_metadata: { full_name: name },
          app_metadata: { hris_role: "employee", employee_id: empId, must_change: true },
        });
        if (error) return json({ error: error.message }, 400);
        await audit("account_create", data.user, { kind: "Employee page account", employee: empId });
        return json({ account: empView(data.user) });
      }
      if (!acct) return json({ error: "This employee has no account yet." }, 404);
      if (action === "emp_password") {
        if (!goodPassword(password)) return json({ error: "The temporary password needs at least 8 characters." }, 400);
        const { data, error } = await sb.auth.admin.updateUserById(acct.id, { password, app_metadata: { ...acct.app_metadata, must_change: true } });
        if (error) throw error;
        await audit("account_password", data.user, { kind: "Employee page account" });
        return json({ account: empView(data.user) });
      }
      if (action === "emp_parts") {
        const parts = b.parts === null ? null : cleanParts(b.parts);
        const { data, error } = await sb.auth.admin.updateUserById(acct.id, { app_metadata: { ...acct.app_metadata, emp_parts: parts } });
        if (error) throw error;
        await audit("account_update", data.user, { emp_parts: { from: acct.app_metadata?.emp_parts ?? null, to: parts } });
        return json({ account: empView(data.user) });
      }
      if (action === "emp_disable" || action === "emp_enable") {
        const { data, error } = await sb.auth.admin.updateUserById(acct.id, { ban_duration: action === "emp_disable" ? OFF : "none" });
        if (error) throw error;
        await audit(action === "emp_disable" ? "account_off" : "account_on", data.user, { kind: "Employee page account" });
        return json({ account: empView(data.user) });
      }
      return json({ error: "Unknown action." }, 400);
    }

    if (action === "create") {
      const email = s(b.email).toLowerCase(), name = s(b.name), password = String(b.password ?? "");
      if (!/^\S+@\S+\.\S+$/.test(email)) return json({ error: "Enter a valid email address." }, 400);
      if (!name) return json({ error: "Enter the person's full name." }, 400);
      if (!goodPassword(password)) return json({ error: "The temporary password needs at least 8 characters." }, 400);
      if (!["admin", "custom"].includes(s(b.role))) return json({ error: "Choose an access level." }, 400);
      const link = await selfMeta(b, "");
      if (typeof link === "string") return json({ error: link }, 400);
      const { data, error } = await sb.auth.admin.createUser({
        email, password, email_confirm: true, user_metadata: { full_name: name },
        app_metadata: { ...link, ...accessMeta(s(b.role), b.access), approver: APPROVERS.includes(s(b.approver)) ? s(b.approver) : "" },
      });
      if (error) return json({ error: /already/i.test(error.message) ? "There is already an account with this email." : error.message }, 400);
      await sb.from("hris_profiles").upsert({ id: data.user.id, name, email, updated_at: new Date().toISOString() });
      await audit("account_create", data.user, diff({}, accOf(data.user)));
      return json({ user: view(data.user) });
    }

    if (!id) return json({ error: "No account given." }, 400);
    const { data: got, error: gerr } = await sb.auth.admin.getUserById(id);
    if (gerr || !got?.user) return json({ error: "That account no longer exists." }, 404);
    const u = got.user, self = id === me.user.id;
    if (isEmp(u)) return json({ error: "This is an employee page account. Manage it from the employee's 201 file." }, 400);
    const admins = async () => (await all()).filter((x) => !isEmp(x) && role(x.app_metadata) === "admin" && view(x).active && x.id !== id).length;

    if (action === "update") {
      const r = s(b.role), ap = s(b.approver), name = s(b.name);
      if (!["admin", "custom"].includes(r) || !APPROVERS.includes(ap)) return json({ error: "Choose an access level." }, 400);
      if (r !== "admin" && role(u.app_metadata) === "admin" && !(await admins())) return json({ error: "Keep at least one admin, or nobody can manage access." }, 400);
      const link = await selfMeta(b, id);
      if (typeof link === "string") return json({ error: link }, 400);
      const { data, error } = await sb.auth.admin.updateUserById(id, {
        app_metadata: { ...u.app_metadata, ...link, ...accessMeta(r, b.access), approver: ap },
        ...(name ? { user_metadata: { ...u.user_metadata, full_name: name } } : {}),
      });
      if (error) throw error;
      if (name) await sb.from("hris_profiles").upsert({ id, name, email: u.email, updated_at: new Date().toISOString() });
      const ch = diff(accOf(u), accOf(data.user));
      if (Object.keys(ch).length) await audit("account_update", data.user, ch);
      return json({ user: view(data.user) });
    }
    if (action === "password") {
      const password = String(b.password ?? "");
      if (!goodPassword(password)) return json({ error: "The new password needs at least 8 characters." }, 400);
      const { data, error } = await sb.auth.admin.updateUserById(id, { password });
      if (error) throw error;
      await audit("account_password", data.user);
      return json({ user: view(data.user) });
    }
    if (action === "disable" || action === "enable") {
      if (action === "disable" && self) return json({ error: "You cannot turn off your own account." }, 400);
      if (action === "disable" && role(u.app_metadata) === "admin" && !(await admins())) return json({ error: "Keep at least one admin, or nobody can manage access." }, 400);
      const { data, error } = await sb.auth.admin.updateUserById(id, { ban_duration: action === "disable" ? OFF : "none" });
      if (error) throw error;
      await audit(action === "disable" ? "account_off" : "account_on", data.user);
      return json({ user: view(data.user) });
    }
    return json({ error: "Unknown action." }, 400);
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
