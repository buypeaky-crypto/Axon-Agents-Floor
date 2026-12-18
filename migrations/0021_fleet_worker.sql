alter table fleet_workflows add column if not exists paused_until timestamptz;

create table if not exists fleet_worker_runs (
  id text primary key,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  outcome text not null default '',
  task_id text,
  note text not null default ''
);

create index if not exists fleet_worker_runs_started_idx on fleet_worker_runs (started_at desc);
