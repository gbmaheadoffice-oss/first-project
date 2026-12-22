-- Audit trail (user, 2026-12-22): every action of every account, seen only by HRIS admins.
-- public.hris_audit is append-only: nobody can change or delete a line, admins included.
--   * every add / change / delete of an HRIS record (hris_docs) is written by a database trigger, so nothing is missed,
--     whichever screen or server function made it; changes list each field that changed, from -> to
--   * sign-in, sign-out, downloads and file uploads/deletes are written by the HRIS page (hris_audit_note)
--   * account changes in Settings (create, access, password reset, turn off/on) are written by hris-admin
-- Writes by the automatic syncs (Jotform, Google Forms, Stock Room sheet) have no account and show as "System".
create table if not exists public.hris_audit (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor uuid,
  actor_email text,
  actor_name text,
  action text not null,          -- create | update | delete | sign_in | sign_out | download | file_upload | file_delete | account_*
  collection text,
  doc_id text,
  label text,                    -- the record's name (employee, request, PO number...)
  changes jsonb,                 -- update: {field: {from, to}}; delete: {"before": data}; others: details
  source text not null default 'hris'
);
create index if not exists hris_audit_at on public.hris_audit (at desc);
create index if not exists hris_audit_actor on public.hris_audit (actor, at desc);
create index if not exists hris_audit_col on public.hris_audit (collection, at desc);

alter table public.hris_audit enable row level security;
revoke all on public.hris_audit from anon, authenticated;
grant select on public.hris_audit to authenticated;
grant select, insert on public.hris_audit to service_role;
grant usage on sequence public.hris_audit_id_seq to service_role;

-- only active admins read it (fresh from auth.users, so a removed admin loses it at once)
create or replace function public.hris_is_admin()
returns boolean language sql stable security definer set search_path = public, auth as $$
  select exists (select 1 from auth.users where id = auth.uid()
    and raw_app_meta_data->>'hris_role' = 'admin' and (banned_until is null or banned_until < now()));
$$;
revoke all on function public.hris_is_admin() from public, anon;
grant execute on function public.hris_is_admin() to authenticated;
drop policy if exists "admins read audit" on public.hris_audit;
create policy "admins read audit" on public.hris_audit for select to authenticated using (public.hris_is_admin());

-- a short name for a record, from whatever it has
create or replace function public.hris_audit_label(col text, d jsonb)
returns text language sql immutable as $$
  select left(coalesce(
    case when col = 'pos' then nullif(d->>'base', '') || case when coalesce((d->>'rev')::int, 0) > 0 then ' rev.' || (d->>'rev') else '' end end,
    nullif(trim(concat_ws(' ', d->>'firstName', d->>'lastName')), ''),
    nullif(d->>'employeeName', ''), nullif(d->>'name', ''), nullif(d->>'fullName', ''), nullif(d->>'requestor', ''),
    nullif(d->>'subject', ''), nullif(d->>'title', ''), nullif(d->>'item', ''), nullif(d->>'fileName', ''), nullif(d->>'filename', ''),
    nullif(d->'jotform'->>'name', '')
  ), 160);
$$;

-- a value as kept in the trail: long ones (tables of rows, big lists) are shortened
create or replace function public.hris_audit_val(v jsonb)
returns jsonb language sql immutable as $$
  select case when v is null then null when octet_length(v::text) <= 1500 then v
    else to_jsonb('(long value, ' || octet_length(v::text) || ' characters)') end;
$$;

create or replace function public.hris_audit_who(uid uuid, out email text, out name text)
language sql stable security definer set search_path = public, auth as $$
  select u.email, coalesce(nullif(p.name, ''), nullif(u.raw_user_meta_data->>'full_name', ''), split_part(u.email, '@', 1))
  from auth.users u left join public.hris_profiles p on p.id = u.id where u.id = uid;
$$;
revoke all on function public.hris_audit_who(uuid) from public, anon, authenticated;

create or replace function public.hris_audit_docs()
returns trigger language plpgsql security definer set search_path = public, auth as $$
declare uid uuid := auth.uid(); act text; ch jsonb := '{}'; k text; d jsonb; em text; nm text; src text := 'hris';
begin
  -- a server function writing for someone (hris-me, hris-admin) names them in updated_by
  if uid is null then
    if tg_op = 'INSERT' and new.updated_by is not null then uid := new.updated_by;
    elsif tg_op = 'UPDATE' and new.updated_by is distinct from old.updated_by then uid := new.updated_by;
    end if;
    if uid is null then src := 'system'; end if;
  end if;
  if tg_op = 'INSERT' then
    act := 'create'; d := new.data;
    ch := null;
  elsif tg_op = 'DELETE' then
    act := 'delete'; d := old.data;
    ch := jsonb_build_object('before', case when octet_length(old.data::text) <= 200000 then old.data else to_jsonb('(too long to keep)'::text) end);
  else
    act := 'update'; d := new.data;
    for k in select key from (select jsonb_object_keys(coalesce(old.data, '{}')) key union select jsonb_object_keys(coalesce(new.data, '{}'))) x loop
      if k in ('updatedAt', 'updated_at') then continue; end if;
      if (old.data->k) is distinct from (new.data->k) then
        ch := ch || jsonb_build_object(k, jsonb_build_object('from', public.hris_audit_val(old.data->k), 'to', public.hris_audit_val(new.data->k)));
      end if;
    end loop;
    if ch = '{}' then return null; end if;   -- nothing really changed (e.g. a sync that found nothing new)
  end if;
  if uid is not null then select x.email, x.name into em, nm from public.hris_audit_who(uid) x; end if;
  insert into public.hris_audit (actor, actor_email, actor_name, action, collection, doc_id, label, changes, source)
  values (uid, em, coalesce(nm, case when uid is null then 'System' end), act,
    coalesce(new.collection, old.collection), coalesce(new.id, old.id), public.hris_audit_label(coalesce(new.collection, old.collection), d), ch, src);
  return null;
end $$;
drop trigger if exists hris_audit_docs on public.hris_docs;
create trigger hris_audit_docs after insert or update or delete on public.hris_docs
  for each row execute function public.hris_audit_docs();

-- what the HRIS page and the Employee page report: sign-in, sign-out, downloads, file uploads and deletes (always as the signed-in account)
create or replace function public.hris_audit_note(act text, what text default '', info jsonb default null)
returns void language plpgsql security definer set search_path = public, auth as $$
declare w record;
begin
  if auth.uid() is null or not exists (select 1 from auth.users where id = auth.uid() and (banned_until is null or banned_until < now())) then return; end if;
  if act not in ('sign_in', 'sign_out', 'download', 'file_upload', 'file_delete', 'open', 'password_change') then raise exception 'unknown action %', act; end if;
  select * into w from public.hris_audit_who(auth.uid());
  insert into public.hris_audit (actor, actor_email, actor_name, action, label, changes, source)
  values (auth.uid(), w.email, w.name, act, left(coalesce(what, ''), 300), case when info is null or octet_length(info::text) > 4000 then null else info end, 'hris');
end $$;
revoke all on function public.hris_audit_note(text, text, jsonb) from public, anon;
grant execute on function public.hris_audit_note(text, text, jsonb) to authenticated;

select 'ok' as result;
