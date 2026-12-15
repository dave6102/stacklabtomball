-- Invoice detail emails (gmail-agent/stacklab_alerts/stacklab_invoice_details.py) read the
-- items that were invoiced through Stripe, with the same key as alert_feed/txn_feed (only its
-- SHA-256 hash is stored, in alert_keys). One row per invoiced item; the script groups rows by
-- invoice id and emails the customer the full details from info@stacklabtomball.com.
create or replace function public.invoice_feed(p_key text, p_from text)
returns table(kind text, id text, data jsonb, class jsonb)
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from public.alert_keys k where k.hash = encode(extensions.digest(p_key, 'sha256'), 'hex')) then
    raise exception 'not_allowed: bad alert key';
  end if;
  return query
    select x.kind, x.id, x.data,
           case when x.kind = 'reg' then (select c.data from public.classes c where c.id = x.data->>'classId') end
      from (
        select 'res'::text as kind, r.id, r.data from public.reservations r
        union all select 'reg', r.id, r.data from public.regs r
        union all select 'mem', r.id, r.data from public.members r
        union all select 'drop', r.id, r.data from public.dropins r
        union all select 'pkg', r.id, r.data from public.packages r
      ) x
     where x.data->'invoice'->>'id' is not null
       and x.data->'invoice'->>'at' >= p_from
     order by x.data->'invoice'->>'at';
end $$;
revoke all on function public.invoice_feed(text, text) from public;
grant execute on function public.invoice_feed(text, text) to anon, authenticated;
