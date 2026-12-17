-- Durable tenant-scoped memory for hosted marketplace task completions.
create table if not exists marketplace_memory_learning_events (
  id text primary key, tenant_id text not null, task_id text not null,
  agent_id text not null, agent_slug text not null, agent_name text not null,
  body text not null, status text not null default 'pending'
    check (status in ('pending','processed','skipped')),
  proposal_id text, processing_error text not null default '',
  created_at timestamptz not null default now(), processed_at timestamptz,
  unique (tenant_id, task_id)
);
create index if not exists marketplace_memory_events_pending
  on marketplace_memory_learning_events (tenant_id, created_at) where status='pending';

create table if not exists marketplace_memory_proposals (
  id text not null, tenant_id text not null, agent_id text not null,
  agent_slug text not null, skill_key text not null,
  kind text not null check (kind in ('skill','note')),
  action text not null check (action='create'),
  title text not null, body text not null, reason text not null,
  source_type text not null check (source_type='task_output'),
  source_ref text not null, run_id text not null,
  status text not null default 'pending-owner-review'
    check (status in ('pending-owner-review','approved','rejected')),
  approved_by text, approved_memory_id text,
  created_at timestamptz not null default now(), decided_at timestamptz,
  primary key (tenant_id,id), unique (tenant_id,source_ref)
);
create index if not exists marketplace_memory_proposals_tenant_status
  on marketplace_memory_proposals (tenant_id,status,created_at desc);
create unique index if not exists marketplace_memory_one_pending_skill
  on marketplace_memory_proposals (tenant_id,skill_key)
  where kind='skill' and status='pending-owner-review';

create table if not exists marketplace_memory_notes (
  tenant_id text not null, id text not null, agent_id text not null,
  agent_slug text not null, skill_key text not null,
  kind text not null check (kind in ('skill','note')),
  title text not null, body text not null,
  status text not null default 'active' check (status in ('active','archived')),
  version integer not null default 1 check (version>0),
  provenance jsonb not null default '[]'::jsonb,
  last_proposal_id text not null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  primary key (tenant_id,id)
);
create index if not exists marketplace_memory_notes_recall
  on marketplace_memory_notes (tenant_id,agent_slug,status,updated_at desc);
create unique index if not exists marketplace_memory_one_active_skill
  on marketplace_memory_notes (tenant_id,skill_key)
  where kind='skill' and status='active';
