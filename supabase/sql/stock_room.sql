-- Stock Room Inventory (Google Sheet) <-> HRIS Withdrawals. Called every 5 minutes by the sheet's script
-- supabase/google-apps-script/stock-room.gs with the public (publishable) key and a secret token; only the token's
-- SHA-256 is kept here (STOCK_SYNC_TOKEN in .env.local).
--   items  the sheet's counts [{key, item, unit, left}] -> config/stock (null = leave as is)
--   done   what the script did with a release [{id, lines: [{key, status, qty, left}]}] -> released.stock
-- Returns the releases still to be deducted, and the Jotform submissions that are only copies of HRIS withdrawals.
create or replace function public.hris_stock_sync(token text, items jsonb default null, done jsonb default '[]')
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare r jsonb; n int := 0; jobs jsonb; copies jsonb;
  now_iso text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
begin
  if encode(extensions.digest(coalesce(token, ''), 'sha256'), 'hex') <> 'TOKEN_SHA256' then raise exception 'not allowed'; end if;
  if jsonb_typeof(coalesce(done, '[]')) <> 'array' or jsonb_array_length(coalesce(done, '[]')) > 500 then raise exception 'done must be a list'; end if;
  for r in select * from jsonb_array_elements(coalesce(done, '[]')) loop
    update hris_docs set data = jsonb_set(data, '{released,stock}', jsonb_build_object('at', now_iso, 'lines', r->'lines')) || jsonb_build_object('updatedAt', now_iso), updated_at = now()
      where collection = 'withdrawals' and id = r->>'id' and jsonb_typeof(data->'released') = 'object' and jsonb_typeof(r->'lines') = 'array';
    if found then n := n + 1; end if;
  end loop;
  if items is not null then
    if jsonb_typeof(items) <> 'array' or jsonb_array_length(items) > 5000 then raise exception 'items must be a list'; end if;
    -- written only when something changed (every write refreshes open HRIS pages)
    insert into hris_docs (collection, id, data, updated_at)
      values ('config', 'stock', jsonb_build_object('id', 'stock', 'items', items, 'changedAt', now_iso), now())
    on conflict (collection, id) do update set data = excluded.data, updated_at = now()
      where hris_docs.data->'items' is distinct from excluded.data->'items';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', w.id, 'sub', coalesce(w.data->'jotform'->>'submissionId', ''),
      'copies', coalesce(w.data->'jotformCopy'->'ids', '[]'), 'email', coalesce(w.data->'jotform'->>'email', e.data->>'email', ''),
      'name', coalesce(nullif(trim(concat_ws(' ', e.data->>'firstName', e.data->>'lastName')), ''), w.data->'jotform'->>'name', ''),
      'lines', w.data->'released'->'lines') order by w.data->'released'->>'at'), '[]') into jobs
    from hris_docs w left join hris_docs e on e.collection = 'employees' and e.id = w.data->>'employeeId'
    where w.collection = 'withdrawals' and w.data->>'status' = 'Approved' and w.data->'released'->'stock' is null
      and jsonb_typeof(w.data->'released'->'lines') = 'array' and jsonb_array_length(w.data->'released'->'lines') > 0;
  select coalesce(jsonb_agg(x), '[]') into copies from hris_docs w, jsonb_array_elements_text(coalesce(w.data->'jotformCopy'->'ids', '[]')) x where w.collection = 'withdrawals';
  return jsonb_build_object('ok', true, 'saved', n, 'jobs', jobs, 'copies', copies);
end $$;
revoke all on function public.hris_stock_sync(text, jsonb, jsonb) from public;
grant execute on function public.hris_stock_sync(text, jsonb, jsonb) to anon, authenticated;
select 'ok' as result;
