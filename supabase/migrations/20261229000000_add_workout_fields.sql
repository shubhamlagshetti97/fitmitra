-- Aligns migration history with live public.logs columns.
-- Safe to run on both fresh and existing databases.

alter table public.logs
  add column if not exists workout_status text,
  add column if not exists workout_summary text,
  add column if not exists workout_duration_minutes integer,
  add column if not exists workout_rpe smallint;
