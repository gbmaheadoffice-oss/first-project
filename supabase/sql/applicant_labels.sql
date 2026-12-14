-- Applicant labels from the Google Sheet (column A dropdown), sent every 5 minutes by the Apps Script
-- supabase/google-apps-script/applicant-labels.gs. The script calls this function with the public (publishable) key
-- and a secret token; only the token's SHA-256 is kept here (SHEET_LABELS_TOKEN in .env.local).
-- Each sheet row is matched to an applicant by Jotform submission ID, else by email, else by first + last name
-- (when several applications match, the one whose Jotform date is nearest the row's date, within 1 day).
-- The label is saved on the applicant as data.sheetLabel; the dropdown's choices go to config/applabels.
create or replace function public.hris_sheet_labels(token text, rows jsonb, options jsonb default '[]', sheet text default '')
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare r jsonb; aid text; lab text; rd date; n_match int := 0; n_set int := 0; n_miss int := 0; c int;
  now_iso text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
begin
  if encode(extensions.digest(coalesce(token, ''), 'sha256'), 'hex') <> '5687cf3db5366f7af65bf7615f282e2e5bd3052cddfd874cbbc0d83849e77aad' then raise exception 'not allowed'; end if;
  if jsonb_typeof(rows) <> 'array' or jsonb_array_length(rows) > 50000 then raise exception 'rows must be a list'; end if;
  create temp table if not exists _ap (id text, sid text, email text, fn text, ln text, d date) on commit drop;
  truncate _ap;
  insert into _ap
    select id, data->'jotform'->>'submissionId', lower(trim(data->'form'->>'email')),
      lower(regexp_replace(coalesce(data->'form'->>'firstName', ''), '[^a-zA-Z]+', '', 'g')),
      lower(regexp_replace(coalesce(data->'form'->>'lastName', ''), '[^a-zA-Z]+', '', 'g')),
      case when coalesce(data->'jotform'->>'createdAt', '') ~ '^\d{4}-\d{2}-\d{2}'
        then (((data->'jotform'->>'createdAt')::timestamp at time zone 'America/New_York') at time zone 'Asia/Manila')::date end
    from hris_docs where collection = 'applicants';
  for r in select * from jsonb_array_elements(rows) loop
    lab := nullif(trim(coalesce(r->>'label', '')), '');
    rd := case when coalesce(r->>'date', '') ~ '^\d{4}-\d{2}-\d{2}$' then (r->>'date')::date end;
    aid := null;
    if coalesce(r->>'sid', '') <> '' then select id into aid from _ap where sid = trim(r->>'sid') limit 1; end if;
    if aid is null and coalesce(r->>'email', '') <> '' then
      select count(*) into c from _ap where email = lower(trim(r->>'email'));
      if c = 1 then select id into aid from _ap where email = lower(trim(r->>'email'));
      elsif c > 1 and rd is not null then
        select id into aid from _ap where email = lower(trim(r->>'email')) and d is not null and abs(d - rd) <= 1 order by abs(d - rd) limit 1;
      end if;
    end if;
    if aid is null and coalesce(r->>'name', '') <> '' then
      select count(*) into c from _ap a where a.fn <> '' and a.ln <> '' and lower(regexp_replace(r->>'name', '[^a-zA-Z]+', '', 'g')) like a.fn || '%' || a.ln;
      if c = 1 then select id into aid from _ap a where a.fn <> '' and a.ln <> '' and lower(regexp_replace(r->>'name', '[^a-zA-Z]+', '', 'g')) like a.fn || '%' || a.ln;
      elsif c > 1 and rd is not null then
        select id into aid from _ap a where a.fn <> '' and a.ln <> '' and lower(regexp_replace(r->>'name', '[^a-zA-Z]+', '', 'g')) like a.fn || '%' || a.ln
          and a.d is not null and abs(a.d - rd) <= 1 order by abs(a.d - rd) limit 1;
      end if;
    end if;
    if aid is null then if lab is not null then n_miss := n_miss + 1; end if; continue; end if;
    n_match := n_match + 1;
    update hris_docs set data = (case when lab is null then data - 'sheetLabel' else data || jsonb_build_object('sheetLabel', lab) end)
        || jsonb_build_object('updatedAt', now_iso), updated_at = now()
      where collection = 'applicants' and id = aid and (data->>'sheetLabel') is distinct from lab;
    if found then n_set := n_set + 1; end if;
  end loop;
  -- the dropdown's choices; written only when something in it changed (every write refreshes open HRIS pages)
  insert into hris_docs (collection, id, data, updated_at)
    values ('config', 'applabels', jsonb_build_object('id', 'applabels', 'options', coalesce(options, '[]'::jsonb), 'sheet', coalesce(sheet, ''),
      'matched', n_match, 'unmatched', n_miss, 'changedAt', now_iso), now())
  on conflict (collection, id) do update set data = excluded.data, updated_at = now()
    where (hris_docs.data - 'changedAt') is distinct from (excluded.data - 'changedAt');
  return jsonb_build_object('ok', true, 'rows', jsonb_array_length(rows), 'matched', n_match, 'changed', n_set, 'not_found', n_miss);
end $$;
revoke all on function public.hris_sheet_labels(text, jsonb, jsonb, text) from public;
grant execute on function public.hris_sheet_labels(text, jsonb, jsonb, text) to anon, authenticated;
select 'ok' as result;
