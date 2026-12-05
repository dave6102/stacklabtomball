-- StackLab in-house trainers (2026-12-05).
-- A customer applies to be a trainer (apps row with type 'trainer'; profile.trainer = 'pending').
-- An owner approves (profile.trainer = 'approved'). The trainer buys a package (packages table:
-- $250 for 12 hours by default, settings keys trainerPkg / trainerHours). Once a package is paid,
-- its hours book single half courts at no charge (reservation.usePkg = true). Cancelling such a
-- booking gives the hours back; refunding a package takes its hours away.
begin;

-- ---------- packages table (same shape and access rules as dropins) ----------
create table if not exists public.packages (
  id text primary key, user_id uuid, data jsonb, updated_at timestamptz default now());
alter table public.packages enable row level security;
drop policy if exists own_insert on public.packages;
drop policy if exists own_read on public.packages;
drop policy if exists owner_all on public.packages;
create policy own_insert on public.packages for insert with check (auth.uid() is not null and user_id = auth.uid());
create policy own_read on public.packages for select using (user_id = auth.uid());
create policy owner_all on public.packages for all using (public.is_owner()) with check (public.is_owner());
grant select, insert, update, delete on public.packages to authenticated;
grant all on public.packages to service_role;

-- ---------- trainer hours left (minutes) ----------
create or replace function public.trainer_minutes_left(uid uuid)
returns integer language sql stable security definer set search_path = public as $$
  select (coalesce((select sum(round(coalesce((data->>'hours')::numeric, 0) * 60))
                      from public.packages
                     where user_id = uid and coalesce(data->>'status', 'active') <> 'cancelled'
                       and coalesce((data->>'paid')::numeric, 0) >= coalesce((data->>'price')::numeric, 0)), 0)
        - coalesce((select sum((data->>'end')::int - (data->>'start')::int)
                      from public.reservations
                     where user_id = uid and data->>'status' = 'confirmed'
                       and coalesce((data->>'usePkg')::boolean, false)), 0))::int
$$;
revoke all on function public.trainer_minutes_left(uuid) from public, anon, authenticated;
grant execute on function public.trainer_minutes_left(uuid) to service_role;

-- ---------- approved trainers, for the membership "your trainer" list ----------
create or replace function public.trainer_list()
returns table(id text, name text) language sql stable security definer set search_path = public as $$
  select p.id, p.data->>'name' from public.profiles p
   where p.data->>'trainer' = 'approved' order by lower(p.data->>'name')
$$;
grant execute on function public.trainer_list() to anon, authenticated;

-- ---------- insert guard: adds packages, trainer-hour bookings, member trainer ----------
create or replace function public.guard_insert()
returns trigger language plpgsql security definer set search_path = public as $$
declare cls jsonb; n int; acc text; price numeric; tr text; hrs numeric; mins int; tname text;
begin
  -- link rows the owner enters (phone bookings, desk sign-ups) to a customer account by email
  if new.user_id is null then
    select user_id into new.user_id from public.profiles
     where lower(data->>'email') = lower(coalesce(new.data->'customer'->>'email', new.data->>'email')) limit 1;
  end if;
  if public.is_owner() then return new; end if;
  new.user_id := auth.uid();
  new.data := jsonb_set(new.data, '{userId}', to_jsonb(auth.uid()::text));
  if tg_table_name = 'apps' then
    new.data := new.data || jsonb_build_object('status', 'pending', 'decidedAt', '', 'ownerNote', '', 'at', public.iso_local());
  elsif tg_table_name = 'reservations' then
    if coalesce((new.data->>'usePkg')::boolean, false) then
      select data->>'trainer' into tr from public.profiles where id = auth.uid()::text;
      if tr is distinct from 'approved' then raise exception 'not_trainer: this account is not an approved StackLab trainer'; end if;
      if (new.data->>'date') < to_char(public.now_local(), 'YYYY-MM-DD') then raise exception 'past: that day has passed'; end if;
      if jsonb_typeof(new.data->'resources') <> 'array' or jsonb_array_length(new.data->'resources') <> 1 then
        raise exception 'pkg_half: trainer hours book one half court at a time';
      end if;
      mins := (new.data->>'end')::int - (new.data->>'start')::int;
      if mins <= 0 or mins % 30 <> 0 then raise exception 'bad_time: pick a length in 30-minute steps'; end if;
      perform pg_advisory_xact_lock(hashtext('pkg:' || auth.uid()::text));
      if public.trainer_minutes_left(auth.uid()) < mins then
        raise exception 'no_hours: not enough trainer hours left for that booking';
      end if;
      new.data := new.data || jsonb_build_object('status', 'confirmed', 'paid', 0, 'total', 0, 'listTotal', 0,
        'usePkg', true, 'by', 'customer', 'createdAt', public.iso_local());
    else
      select data->>'access' into acc from public.profiles where id = auth.uid()::text;
      if acc is distinct from 'approved' then raise exception 'not_approved: this account is not approved for court rentals'; end if;
      if (new.data->>'date') < to_char(public.now_local(), 'YYYY-MM-DD') then raise exception 'past: that day has passed'; end if;
      new.data := new.data || jsonb_build_object('status', 'confirmed', 'paid', 0, 'by', 'customer', 'createdAt', public.iso_local(), 'usePkg', false);
    end if;
  elsif tg_table_name = 'regs' then
    select data into cls from public.classes where id = new.data->>'classId';
    if cls is null or cls->>'status' <> 'active' then raise exception 'class_closed: this class is not open'; end if;
    perform pg_advisory_xact_lock(hashtext('class:' || (new.data->>'classId')));
    select count(*) into n from public.regs where data->>'classId' = new.data->>'classId' and data->>'status' = 'active';
    if n >= (cls->>'capacity')::int then raise exception 'class_full: this class just filled up'; end if;
    new.data := new.data || jsonb_build_object('status', 'active', 'paid', 0, 'due', (cls->'price'), 'at', public.iso_local());
  elsif tg_table_name = 'members' then
    price := (public.setting('membership'))::numeric;
    new.data := new.data || jsonb_build_object('status', 'active', 'price', price, 'owed', price, 'cancelledAt', '');
    -- keep the chosen trainer only if it is a real approved trainer; store their current name
    if jsonb_typeof(new.data->'trainer') = 'object' then
      select data->>'name' into tname from public.profiles
       where id = new.data->'trainer'->>'id' and data->>'trainer' = 'approved';
      new.data := new.data || jsonb_build_object('trainer', case when tname is null then 'null'::jsonb
        else jsonb_build_object('id', new.data->'trainer'->>'id', 'name', tname) end);
    else
      new.data := new.data || jsonb_build_object('trainer', 'null'::jsonb);
    end if;
  elsif tg_table_name = 'dropins' then
    price := (public.setting('dropIn'))::numeric;
    new.data := new.data || jsonb_build_object('price', price, 'due', price);
  elsif tg_table_name = 'packages' then
    select data->>'trainer' into tr from public.profiles where id = auth.uid()::text;
    if tr is distinct from 'approved' then raise exception 'not_trainer: this account is not an approved StackLab trainer'; end if;
    price := coalesce((public.setting('trainerPkg'))::numeric, 250);
    hrs := coalesce((public.setting('trainerHours'))::numeric, 12);
    new.data := new.data || jsonb_build_object('price', price, 'hours', hrs, 'due', price, 'paid', 0,
      'status', 'active', 'at', public.iso_local());
  end if;
  return new;
end $$;

drop trigger if exists guard_ins on public.packages;
create trigger guard_ins before insert on public.packages for each row execute function public.guard_insert();

-- ---------- profile guard: customers may only ask (pending), never approve themselves ----------
create or replace function public.guard_profiles()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if public.is_owner() then return new; end if;
  new.user_id := old.user_id; new.id := old.id;
  new.data := jsonb_set(new.data, '{email}', old.data->'email');
  new.data := jsonb_set(new.data, '{id}', old.data->'id');
  if (new.data->>'access') is distinct from (old.data->>'access')
     and not ((new.data->>'access') = 'pending' and coalesce(old.data->>'access', 'none') in ('none', 'declined')) then
    raise exception 'not_allowed: only the owner can change court-rental access';
  end if;
  if (new.data->>'trainer') is distinct from (old.data->>'trainer')
     and not ((new.data->>'trainer') = 'pending' and coalesce(old.data->>'trainer', 'none') in ('none', 'declined')) then
    raise exception 'not_allowed: only the owner can approve trainers';
  end if;
  new.updated_at := now();
  return new;
end $$;

-- ---------- payments: the new 'pkg' kind ----------
create or replace function public.txn_owner()
returns trigger language plpgsql security definer set search_path = public as $$
declare k text := new.data->'ref'->>'kind'; rid text := new.data->'ref'->>'id';
begin
  new.user_id := case k
    when 'res' then (select user_id from public.reservations where id = rid)
    when 'reg' then (select user_id from public.regs where id = rid)
    when 'mem' then (select user_id from public.members where id = rid)
    when 'drop' then (select user_id from public.dropins where id = rid)
    when 'pkg' then (select user_id from public.packages where id = rid) end;
  return new;
end $$;

create or replace function public.apply_stripe_payment(
  p_txn_id text, p_kind text, p_item_id text, p_amount numeric,
  p_type text, p_desc text, p_stripe jsonb, p_patch jsonb default '{}'::jsonb)
returns boolean language plpgsql security definer set search_path = public as $$
declare tbl text := case p_kind when 'res' then 'reservations' when 'reg' then 'regs'
                                when 'mem' then 'members' when 'drop' then 'dropins' when 'pkg' then 'packages' end;
        d jsonb;
begin
  if tbl is null then raise exception 'unknown kind %', p_kind; end if;
  insert into public.txns (id, data) values (p_txn_id, jsonb_build_object(
    'id', p_txn_id, 'at', public.iso_local(), 'type', p_type, 'desc', p_desc,
    'amount', round(p_amount, 2), 'method', 'card',
    'ref', jsonb_build_object('kind', p_kind, 'id', p_item_id), 'stripe', p_stripe))
  on conflict (id) do nothing;
  if not found then return false; end if;

  execute format('select data from public.%I where id = $1 for update', tbl) into d using p_item_id;
  if d is null then return true; end if;  -- item deleted; the payment is still on record
  if p_kind = 'res' then
    d := d || jsonb_build_object('paid', least(coalesce((d->>'total')::numeric, 0),
                                               coalesce((d->>'paid')::numeric, 0) + p_amount));
  elsif p_kind in ('reg', 'drop', 'pkg') then
    d := d || jsonb_build_object('due', greatest(0, coalesce((d->>'due')::numeric, 0) - p_amount),
                                 'paid', coalesce((d->>'paid')::numeric, 0) + p_amount);
  else
    d := d || jsonb_build_object('owed', greatest(0, coalesce((d->>'owed')::numeric, 0) - p_amount));
  end if;
  execute format('update public.%I set data = $1 || $2, updated_at = now() where id = $3', tbl)
    using d, coalesce(p_patch, '{}'::jsonb), p_item_id;
  return true;
end $$;
revoke all on function public.apply_stripe_payment(text,text,text,numeric,text,text,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.apply_stripe_payment(text,text,text,numeric,text,text,jsonb,jsonb) to service_role;

create or replace function public.patch_item(p_kind text, p_item_id text, p_patch jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare tbl text := case p_kind when 'res' then 'reservations' when 'reg' then 'regs'
                                when 'mem' then 'members' when 'drop' then 'dropins' when 'pkg' then 'packages' end;
begin
  if tbl is null then raise exception 'unknown kind %', p_kind; end if;
  execute format('update public.%I set data = data || $1, updated_at = now() where id = $2', tbl)
    using p_patch, p_item_id;
end $$;
revoke all on function public.patch_item(text,text,jsonb) from public, anon, authenticated;
grant execute on function public.patch_item(text,text,jsonb) to service_role;

create or replace function public.apply_stripe_refund(
  p_txn_id text, p_refund_of text, p_amount numeric, p_desc text, p_stripe jsonb)
returns boolean language plpgsql security definer set search_path = public as $$
declare o jsonb; k text; rid text; tbl text; d jsonb;
begin
  select data into o from public.txns where id = p_refund_of for update;
  if o is null then raise exception 'payment % not found', p_refund_of; end if;
  k := o->'ref'->>'kind'; rid := o->'ref'->>'id';
  insert into public.txns (id, data) values (p_txn_id, jsonb_build_object(
    'id', p_txn_id, 'at', public.iso_local(), 'type', 'refund', 'desc', p_desc,
    'amount', -round(p_amount, 2), 'method', 'card', 'ref', o->'ref', 'refundOf', p_refund_of, 'stripe', p_stripe))
  on conflict (id) do nothing;
  if not found then return false; end if;
  tbl := case k when 'res' then 'reservations' when 'reg' then 'regs' when 'drop' then 'dropins' when 'pkg' then 'packages' end;
  if tbl is null then return true; end if;  -- memberships: the refund is on record, nothing else changes
  execute format('select data from public.%I where id = $1 for update', tbl) into d using rid;
  if d is null then return true; end if;
  execute format('update public.%I set data = data || $1, updated_at = now() where id = $2', tbl)
    using jsonb_build_object('paid', greatest(0, coalesce((d->>'paid')::numeric, 0) - p_amount)), rid;
  return true;
end $$;
revoke all on function public.apply_stripe_refund(text,text,numeric,text,jsonb) from public, anon, authenticated;
grant execute on function public.apply_stripe_refund(text,text,numeric,text,jsonb) to service_role;

commit;
