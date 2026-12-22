-- Purchase Orders (user, 2026-12-22): when a purchase requisition is approved (in the HRIS or in Jotform), a draft purchase
-- order is made at once in hris_docs collection 'pos'. A draft has no number: PO-YY-NNN (YY = year, Philippine time; NNN
-- counts up within the year) is given when the PO is sent to the supplier (hris_po_issue), so the numbers follow the
-- order the POs go out (user: a draft must not hold a number while another PO is finished first). Revisions are made in
-- the HRIS page as new records "PO-26-001 rev.1", "rev.2", …; the old one is kept (status Superseded).
--   pos record: {id, base, rev, purchaseId, status Draft|Sent|Superseded, date, createdAt, createdBy, requestor,
--                prDate, items [{item, qty, unit, price}], total, supplier {...}, terms, deliveryDate, deliverTo, notes}

-- Makes the draft PO of an approved requisition if it has none yet, and returns its id. Called by the trigger below and by
-- the HRIS ("Make purchase order" for requisitions approved before this existed).
create or replace function public.hris_po_make(pid text)
returns text language plpgsql security definer set search_path = public as $$
declare pr jsonb; e jsonb; found_id text; who text; ts text;
begin
  if auth.uid() is not null and not public.hris_can_write() then raise exception 'not allowed'; end if;
  select data into pr from hris_docs where collection = 'purchases' and id = pid;
  if pr is null or pr->>'status' is distinct from 'Approved' then return null; end if;
  perform pg_advisory_xact_lock(hashtext('hris_po_make:' || pid));
  select id into found_id from hris_docs where collection = 'pos' and data->>'purchaseId' = pid limit 1;
  if found_id is not null then return found_id; end if;
  select data into e from hris_docs where collection = 'employees' and id = coalesce(pr->>'employeeId', '') and coalesce(pr->>'employeeId', '') <> '';
  who := coalesce(nullif(trim(concat_ws(' ', e->>'firstName', e->>'lastName')), ''), pr->'jotform'->>'name', '');
  ts := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  insert into hris_docs (collection, id, data, updated_at)
  values ('pos', 'po-' || pid, jsonb_build_object(
    'id', 'po-' || pid, 'base', '', 'rev', 0, 'purchaseId', pid, 'status', 'Draft',
    'date', to_char(now() at time zone 'Asia/Manila', 'YYYY-MM-DD'), 'createdAt', ts, 'updatedAt', ts,
    'createdBy', coalesce(auth.uid()::text, 'auto'), 'requestor', who, 'prDate', coalesce(pr->>'date', ''),
    'items', coalesce((select jsonb_agg(jsonb_build_object('item', coalesce(i->>'item', ''), 'qty', coalesce(i->>'qty', ''),
        'unit', coalesce(i->>'unit', ''), 'price', coalesce(i->>'price', '')))
      from jsonb_array_elements(case when jsonb_typeof(pr->'items') = 'array' then pr->'items' else '[]' end) i
      where coalesce(i->>'item', '') <> ''), '[]'),
    'total', coalesce(pr->'total', '0'::jsonb), 'supplier', '{}'::jsonb, 'terms', '', 'deliveryDate', '',
    'deliverTo', '1088 Gov. Drive Bancal, Carmona Cavite', 'notes', ''), now())
  on conflict (collection, id) do nothing;
  return 'po-' || pid;
end $$;
revoke all on function public.hris_po_make(text) from public, anon;
grant execute on function public.hris_po_make(text) to authenticated, service_role;

-- Gives a draft PO its number when it is sent to the supplier, and returns it (a PO that has one keeps it).
-- One number at a time, so two POs sent at the same moment never get the same number.
create or replace function public.hris_po_issue(poid text)
returns text language plpgsql security definer set search_path = public as $$
declare d jsonb; yy text; n integer; no text;
begin
  if auth.uid() is not null and not public.hris_can_write() then raise exception 'not allowed'; end if;
  perform pg_advisory_xact_lock(hashtext('hris_po_number'));
  select data into d from hris_docs where collection = 'pos' and id = poid;
  if d is null then return null; end if;
  if coalesce(d->>'base', '') <> '' then return d->>'base'; end if;
  yy := to_char(now() at time zone 'Asia/Manila', 'YY');
  select coalesce(max((regexp_match(data->>'base', '^PO-' || yy || '-(\d+)$'))[1]::integer), 0) + 1 into n
    from hris_docs where collection = 'pos';
  no := 'PO-' || yy || '-' || lpad(n::text, 3, '0');
  update hris_docs set data = data || jsonb_build_object('base', no, 'issuedAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
    updated_at = now() where collection = 'pos' and id = poid;
  return no;
end $$;
revoke all on function public.hris_po_issue(text) from public, anon;
grant execute on function public.hris_po_issue(text) to authenticated, service_role;

-- Drafts made before numbers were given on sending give their number back (2026-12-22).
update hris_docs set data = data || '{"base": ""}'::jsonb, updated_at = now()
  where collection = 'pos' and data->>'status' = 'Draft' and coalesce((data->>'rev')::integer, 0) = 0 and coalesce(data->>'base', '') <> '';

-- A requisition that becomes Approved gets its PO (requisitions that were already approved are left alone).
create or replace function public.hris_po_on_approve()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.data->>'status' = 'Approved' and (tg_op = 'INSERT' or old.data->>'status' is distinct from 'Approved') then
    perform public.hris_po_make(new.id);
  end if;
  return new;
end $$;
revoke all on function public.hris_po_on_approve() from public, anon, authenticated;
drop trigger if exists hris_po_on_approve on public.hris_docs;
create trigger hris_po_on_approve after insert or update on public.hris_docs
  for each row when (new.collection = 'purchases') execute function public.hris_po_on_approve();

select 'ok' as result;
