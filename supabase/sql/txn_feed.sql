-- Daily year-to-date transactions email (gmail-agent/stacklab_alerts/stacklab_ytd.py).
-- Same key as alert_feed(): only its hash is stored in alert_keys. Returns every payment,
-- refund and adjustment on or after p_from (YYYY-MM-DD), with the customer's name and email.
create or replace function public.txn_feed(p_key text, p_from text)
returns table(id text, data jsonb, who text, email text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from public.alert_keys k where k.hash = encode(extensions.digest(p_key, 'sha256'), 'hex')) then
    raise exception 'not_allowed: bad alert key';
  end if;
  return query
    select t.id, t.data - 'stripe',
           coalesce(i.d->'customer'->>'name', i.d->>'name', p.data->>'name'),
           coalesce(i.d->'customer'->>'email', i.d->>'email', p.data->>'email')
      from public.txns t
      left join lateral (select case t.data->'ref'->>'kind'
          when 'res'  then (select r.data from public.reservations r where r.id = t.data->'ref'->>'id')
          when 'reg'  then (select r.data from public.regs r where r.id = t.data->'ref'->>'id')
          when 'mem'  then (select r.data from public.members r where r.id = t.data->'ref'->>'id')
          when 'drop' then (select r.data from public.dropins r where r.id = t.data->'ref'->>'id')
          when 'pkg'  then (select r.data from public.packages r where r.id = t.data->'ref'->>'id') end as d) i on true
      left join public.profiles p on p.user_id = t.user_id
     where t.data->>'at' >= p_from
     order by t.data->>'at';
end $$;
revoke all on function public.txn_feed(text, text) from public;
grant execute on function public.txn_feed(text, text) to anon, authenticated;
