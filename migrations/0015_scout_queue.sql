create table if not exists scout_jobs (
  id text primary key,
  kind text not null check (kind = 'catalog_refresh'),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'completed', 'failed')),
  attempts integer not null default 0,
  max_attempts integer not null default 3,
  available_at timestamptz not null default now(),
  lease_owner text,
  lease_until timestamptz,
  last_error text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists scout_jobs_ready_idx on scout_jobs (status, available_at, created_at);
create index if not exists scout_jobs_lease_idx on scout_jobs (lease_until) where status = 'running';
