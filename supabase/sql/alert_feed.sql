-- Owner email alerts (gmail-agent/stacklab_alerts) read pending applications with a key,
-- not an owner password. Only the key's SHA-256 hash is stored; the key itself lives in the
-- alerts script's config.json. The feed returns pending applications and the applicant's
-- name/email/phone/username, nothing else.
begin;
create table if not exists public.alert_keys (hash text primary key, note text, created_at timestamptz default now());
alter table public.alert_keys enable row level security;   -- no policies: unreadable from the site
revoke all on public.alert_keys from anon, authenticated;

create or replace function public.alert_feed(p_key text)
returns table(id text, data jsonb, person jsonb)
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from public.alert_keys k where k.hash = encode(extensions.digest(p_key, 'sha256'), 'hex')) then
    raise exception 'not_allowed: bad alert key';
  end if;
  return query
    select a.id, a.data, jsonb_build_object('name', p.data->>'name', 'email', p.data->>'email',
                                           'phone', p.data->>'phone', 'username', p.data->>'username')
      from public.apps a left join public.profiles p on p.user_id = coalesce(a.user_id, (a.data->>'userId')::uuid)
     where a.data->>'status' = 'pending';
end $$;
revoke all on function public.alert_feed(text) from public;
grant execute on function public.alert_feed(text) to anon, authenticated;
commit;
