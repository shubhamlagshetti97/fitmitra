select column_name, data_type
from information_schema.columns
where table_schema = 'public'
  and table_name = 'logs'
  and column_name in (
    'workout_status',
    'workout_summary',
    'workout_duration_minutes',
    'workout_rpe'
  )
order by column_name;

notify pgrst, 'reload schema';

SELECT
    id,
    email,
    email_confirmed_at,
    created_at
FROM auth.users
WHERE lower(email) = lower('sh_test@yopmail.com');