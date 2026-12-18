alter table fleet_tasks add column if not exists lease_until timestamptz;
