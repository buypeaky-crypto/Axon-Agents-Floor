alter table fleet_tasks add column if not exists last_attempt_at timestamptz;
