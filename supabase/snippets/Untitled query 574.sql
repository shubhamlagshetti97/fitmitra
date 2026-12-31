-- FitTrack AI Phase 2 migration
-- Adds optional structured workout fields without rewriting or deleting legacy logs.
-- Safe to run more than once.

alter table public.logs
  add column if not exists workout_status text,
  add column if not exists workout_summary text,
  add column if not exists workout_duration_minutes integer,
  add column if not exists workout_rpe smallint;

-- Add validation constraints only when they are not already present.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.logs'::regclass and conname = 'logs_workout_status_check'
  ) then
    alter table public.logs
      add constraint logs_workout_status_check
      check (workout_status is null or workout_status in ('completed', 'not_completed'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.logs'::regclass and conname = 'logs_workout_summary_check'
  ) then
    alter table public.logs
      add constraint logs_workout_summary_check
      check (workout_summary is null or workout_summary in ('shortened', 'changed', 'other'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.logs'::regclass and conname = 'logs_workout_duration_check'
  ) then
    alter table public.logs
      add constraint logs_workout_duration_check
      check (workout_duration_minutes is null or workout_duration_minutes between 1 and 600);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.logs'::regclass and conname = 'logs_workout_rpe_check'
  ) then
    alter table public.logs
      add constraint logs_workout_rpe_check
      check (workout_rpe is null or workout_rpe between 1 and 10);
  end if;
end $$;

comment on column public.logs.workout_status is 'Optional structured completion status; null preserves legacy records.';
comment on column public.logs.workout_summary is 'Optional quick summary: shortened session, changed exercises, or other.';
comment on column public.logs.workout_duration_minutes is 'Optional actual workout duration in minutes.';
comment on column public.logs.workout_rpe is 'Optional perceived workout intensity, integer 1-10.';

-- No changes are made to measurements: weight and waist continue to be stored there.
-- Profile planned workout duration is stored in profiles.data JSONB; no table alteration is needed.
