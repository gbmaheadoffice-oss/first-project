-- Time Keep uploads (collection 'timekeep', which Payroll reads) are seen and changed only by the account that uploaded
-- them (data.by = the uploader's user id). User, 2026-12-14: "pag nag-upload ung isang account sa payroll, hindi ko
-- nakikita, same way sakin" (separate accounts for Rowell and Head Office). Other collections are unchanged.
drop policy if exists "staff read" on public.hris_docs;
drop policy if exists "staff insert" on public.hris_docs;
drop policy if exists "staff update" on public.hris_docs;
drop policy if exists "staff delete" on public.hris_docs;
create policy "staff read" on public.hris_docs for select to authenticated
  using (public.hris_can_read() and (collection <> 'timekeep' or data->>'by' = auth.uid()::text));
create policy "staff insert" on public.hris_docs for insert to authenticated
  with check (public.hris_can_write() and (collection <> 'timekeep' or data->>'by' = auth.uid()::text));
create policy "staff update" on public.hris_docs for update to authenticated
  using (public.hris_can_write() and (collection <> 'timekeep' or data->>'by' = auth.uid()::text))
  with check (public.hris_can_write() and (collection <> 'timekeep' or data->>'by' = auth.uid()::text));
create policy "staff delete" on public.hris_docs for delete to authenticated
  using (public.hris_can_write() and (collection <> 'timekeep' or data->>'by' = auth.uid()::text));
select 'ok' as result;
