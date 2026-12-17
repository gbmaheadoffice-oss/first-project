-- My Page (HRIS self-service for office staff; Settings -> User access).
-- A staff account may be linked to its own 201 file (app_metadata.employee_id) and may file requests
-- (app_metadata.self_file). The edge function hris-me returns only that person's own records and adds their requests.
-- Accounts with My Page only have hris_role 'self': hris_can_read() and hris_can_write() list the roles they accept
-- (employee_portal.sql, user_access.sql) and 'self' is in neither, so these accounts cannot read the HRIS tables or files.

-- hris-me adds the requests filed on My Page
grant insert on public.hris_docs to service_role;

select 'ok' as result;
