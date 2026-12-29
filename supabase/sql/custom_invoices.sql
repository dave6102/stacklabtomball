-- Custom and monthly invoices (2026-12-29).
-- Custom invoice items live in the packages table (custom: true, hours: 0), so payments, refunds,
-- receipts and voids work as they do for every other item. Monthly invoices are a schedule row
-- (schedule: 'monthly'); stripe-api's runRecurring adds that month's items with the service key.
-- The insert guard treated the service key like a customer and refused it. Let it through.
do $$
declare f text := pg_get_functiondef('public.guard_insert()'::regprocedure);
        old_line text := 'if public.is_owner() then return new; end if;';
        new_line text := 'if public.is_owner() or auth.role() = ''service_role'' then return new; end if;';
begin
  if position(new_line in f) > 0 then return; end if;  -- already applied
  if position(old_line in f) = 0 then raise exception 'guard_insert() is not the version this patch expects'; end if;
  execute replace(f, old_line, new_line);
end $$;
