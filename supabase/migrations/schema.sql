-- Fitness & Nutrition Tracker: database schema (version 2)
-- Run this in Supabase: SQL Editor > New query > paste > Run.
-- It is safe to run again on a project that already has version 1: it only adds what is missing.
-- (Supabase may warn about "destructive operations" because of the "drop policy if exists" lines.
--  Those only replace access rules. No tables or data are deleted.)

-- ---------- Tables ----------

-- One row per user: inputs, weekly eating pattern, food preferences, generated targets
create table if not exists public.profiles (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  data       jsonb not null default '{}'::jsonb,
  pattern    jsonb not null default '[]'::jsonb,
  prefs      jsonb not null default '{}'::jsonb,
  targets    jsonb,
  updated_at timestamptz not null default now()
);

-- Current meal plan (one per user)
create table if not exists public.meal_plans (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  plan       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Daily log entries
create table if not exists public.logs (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  log_date    date not null,
  workout     text default '',
  exercises   text default '',
  treadmill   text default '',
  breakfast   text default '',
  lunch       text default '',
  dinner      text default '',
  snacks      text default '',
  walks       text default '',
  status      text not null default 'pending',
  analysis    jsonb,
  analysed_at timestamptz,
  created_at  timestamptz not null default now(),
  unique (user_id, log_date)
);
create index if not exists logs_user_date_idx on public.logs (user_id, log_date desc);

-- Body measurements (weight and waist), one row per user per day
create table if not exists public.measurements (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  measured_on date not null,
  weight_kg   numeric(5,1),
  waist_cm    numeric(5,1),
  note        text default '',
  created_at  timestamptz not null default now(),
  unique (user_id, measured_on)
);
create index if not exists measurements_user_date_idx on public.measurements (user_id, measured_on desc);

-- Per-user daily counter that limits AI calls (protects your AI bill)
create table if not exists public.api_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  day     date not null default current_date,
  calls   int  not null default 0,
  primary key (user_id, day)
);

-- Record of every AI call (used by the admin dashboard). Only the server can read or write it.
create table if not exists public.api_log (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid references auth.users (id) on delete cascade,
  action        text,
  ok            boolean not null default true,
  model         text,
  input_tokens  int default 0,
  output_tokens int default 0,
  ms            int,
  error         text,
  created_at    timestamptz not null default now()
);
create index if not exists api_log_user_idx    on public.api_log (user_id, created_at desc);
create index if not exists api_log_created_idx on public.api_log (created_at desc);

-- ---------- Row Level Security: each user sees only their own rows ----------

alter table public.profiles     enable row level security;
alter table public.meal_plans   enable row level security;
alter table public.logs         enable row level security;
alter table public.measurements enable row level security;
alter table public.api_usage    enable row level security;
alter table public.api_log      enable row level security;

drop policy if exists "own profile"      on public.profiles;
drop policy if exists "own plan"         on public.meal_plans;
drop policy if exists "own logs"         on public.logs;
drop policy if exists "own measurements" on public.measurements;
drop policy if exists "own usage"        on public.api_usage;

create policy "own profile" on public.profiles
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create policy "own plan" on public.meal_plans
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create policy "own logs" on public.logs
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create policy "own measurements" on public.measurements
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create policy "own usage" on public.api_usage
  for select to authenticated
  using (user_id = auth.uid());

-- api_log has no policy on purpose: normal users cannot read or write it at all.

-- ---------- Permissions ----------
-- Logged-in users get access; Row Level Security limits them to their own rows. Anonymous visitors get nothing.

grant usage on schema public to authenticated;
grant select, insert, update, delete on public.profiles     to authenticated;
grant select, insert, update, delete on public.meal_plans   to authenticated;
grant select, insert, update, delete on public.logs         to authenticated;
grant select, insert, update, delete on public.measurements to authenticated;
grant select on public.api_usage to authenticated;

-- The server functions (service role) record and read AI calls
grant select, insert on public.api_log to service_role;

-- ---------- Usage limiter (called only by the server function) ----------

create or replace function public.bump_usage(p_user uuid, p_limit int)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare c int;
begin
  insert into public.api_usage (user_id, day, calls)
  values (p_user, current_date, 1)
  on conflict (user_id, day) do update set calls = public.api_usage.calls + 1
  returning calls into c;
  return c <= p_limit;
end;
$$;

revoke all on function public.bump_usage(uuid, int) from public, anon, authenticated;
grant execute on function public.bump_usage(uuid, int) to service_role;

-- ---------- Admin dashboard statistics (called only by the admin function) ----------

create or replace function public.admin_user_stats(p_tz text default 'Asia/Kolkata')
returns table (
  user_id uuid,
  logs_count bigint,
  analysed_count bigint,
  log_days bigint,
  active_days bigint,
  measurements_count bigint,
  calls_total bigint,
  calls_7d bigint,
  calls_today bigint,
  errors_total bigint,
  input_tokens bigint,
  output_tokens bigint,
  last_call timestamptz,
  has_targets boolean,
  has_plan boolean,
  goal text
)
language sql
stable
security definer
set search_path = public
as $$
  with lg as (
    select l.user_id as uid,
           count(*) as logs_count,
           count(*) filter (where l.status = 'done') as analysed_count,
           count(distinct l.log_date) as log_days
    from public.logs l
    group by l.user_id
  ),
  ms as (
    select m.user_id as uid, count(*) as measurements_count
    from public.measurements m
    group by m.user_id
  ),
  ap as (
    select a.user_id as uid,
           count(*) as calls_total,
           count(*) filter (where a.created_at >= now() - interval '7 days') as calls_7d,
           count(*) filter (where (a.created_at at time zone p_tz)::date = (now() at time zone p_tz)::date) as calls_today,
           count(*) filter (where not a.ok) as errors_total,
           coalesce(sum(a.input_tokens), 0)::bigint as input_tokens,
           coalesce(sum(a.output_tokens), 0)::bigint as output_tokens,
           max(a.created_at) as last_call
    from public.api_log a
    group by a.user_id
  ),
  ad as (
    select x.uid, count(distinct x.d) as active_days
    from (
      select a.user_id as uid, (a.created_at at time zone p_tz)::date as d from public.api_log a
      union all
      select l.user_id, (l.created_at at time zone p_tz)::date from public.logs l
      union all
      select m.user_id, (m.created_at at time zone p_tz)::date from public.measurements m
    ) x
    group by x.uid
  )
  select u.id,
         coalesce(lg.logs_count, 0),
         coalesce(lg.analysed_count, 0),
         coalesce(lg.log_days, 0),
         coalesce(ad.active_days, 0),
         coalesce(ms.measurements_count, 0),
         coalesce(ap.calls_total, 0),
         coalesce(ap.calls_7d, 0),
         coalesce(ap.calls_today, 0),
         coalesce(ap.errors_total, 0),
         coalesce(ap.input_tokens, 0),
         coalesce(ap.output_tokens, 0),
         ap.last_call,
         (p.targets is not null),
         (mp.user_id is not null),
         (p.data ->> 'goal')
  from auth.users u
  left join lg on lg.uid = u.id
  left join ms on ms.uid = u.id
  left join ap on ap.uid = u.id
  left join ad on ad.uid = u.id
  left join public.profiles p on p.user_id = u.id
  left join public.meal_plans mp on mp.user_id = u.id;
$$;

create or replace function public.admin_daily_series(p_days int default 30, p_tz text default 'Asia/Kolkata')
returns table (
  day date,
  calls bigint,
  errors bigint,
  users bigint,
  input_tokens bigint,
  output_tokens bigint
)
language sql
stable
security definer
set search_path = public
as $$
  select d.day,
         count(a.id),
         count(a.id) filter (where not a.ok),
         count(distinct a.user_id),
         coalesce(sum(a.input_tokens), 0)::bigint,
         coalesce(sum(a.output_tokens), 0)::bigint
  from (
    select generate_series(
             (now() at time zone p_tz)::date - (p_days - 1),
             (now() at time zone p_tz)::date,
             interval '1 day'
           )::date as day
  ) d
  left join public.api_log a on (a.created_at at time zone p_tz)::date = d.day
  group by d.day
  order by d.day;
$$;

revoke all on function public.admin_user_stats(text) from public, anon, authenticated;
revoke all on function public.admin_daily_series(int, text) from public, anon, authenticated;
grant execute on function public.admin_user_stats(text) to service_role;
grant execute on function public.admin_daily_series(int, text) to service_role;
