create table if not exists hosted_mcp_tool_grants (
  id text primary key,
  user_id text not null references "user"("id") on delete cascade,
  surface text not null check (surface in ('owner','customer')),
  agent_id text not null,
  tool_name text not null,
  enabled boolean not null default false,
  resources jsonb not null default '{}'::jsonb,
  created_by_user_id text not null references "user"("id") on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, surface, agent_id, tool_name)
);

create index if not exists hosted_mcp_tool_grants_lookup_idx
  on hosted_mcp_tool_grants (user_id, surface, enabled);

create table if not exists hosted_mcp_tool_audit (
  id text primary key,
  user_id text not null references "user"("id") on delete cascade,
  surface text not null check (surface in ('owner','customer')),
  agent_id text not null,
  run_id text not null,
  tool_name text not null,
  event text not null check (event in ('started','finished')),
  status text check (status in ('success','denied','error')),
  duration_ms integer not null default 0,
  input_hash text not null,
  output_hash text,
  reason_code text,
  created_at timestamptz not null default now()
);

create index if not exists hosted_mcp_tool_audit_user_idx
  on hosted_mcp_tool_audit (user_id, surface, created_at desc);
