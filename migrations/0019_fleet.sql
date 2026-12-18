create table if not exists fleet_workflows (
  id text primary key,
  user_id text not null,
  surface text not null,
  objective text not null,
  idempotency_key text not null unique,
  state text not null,
  paused_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists fleet_tasks (
  id text primary key,
  workflow_id text not null references fleet_workflows(id) on delete cascade,
  agent_id text not null,
  role text not null,
  title text not null,
  instructions text not null,
  state text not null,
  depends_on text not null,
  attempts integer not null default 0,
  max_attempts integer not null default 3,
  result text,
  error text,
  idempotency_key text not null,
  unique (workflow_id, idempotency_key)
);

create index if not exists fleet_tasks_workflow_idx on fleet_tasks(workflow_id);
create index if not exists fleet_workflows_user_idx on fleet_workflows(user_id, updated_at desc);
