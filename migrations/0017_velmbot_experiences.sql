-- Separate, authenticated owner and customer VelmBot conversations.
create table if not exists velmbot_conversations (
  id text primary key,
  user_id text not null references "user"("id") on delete cascade,
  surface text not null check (surface in ('owner','customer')),
  title text not null default 'New conversation',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists velmbot_conversations_user_surface_updated
  on velmbot_conversations(user_id, surface, updated_at desc);

create table if not exists velmbot_messages (
  id text primary key,
  conversation_id text not null references velmbot_conversations(id) on delete cascade,
  user_id text not null references "user"("id") on delete cascade,
  role text not null check (role in ('user','assistant')),
  content text not null check (char_length(content) between 1 and 10000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists velmbot_messages_conversation_created
  on velmbot_messages(conversation_id, created_at asc);
create index if not exists velmbot_messages_user_created
  on velmbot_messages(user_id, created_at desc);

create table if not exists velmbot_usage (
  user_id text not null references "user"("id") on delete cascade,
  surface text not null check (surface in ('owner','customer')),
  usage_day date not null default current_date,
  request_count integer not null default 0 check (request_count >= 0),
  primary key (user_id, surface, usage_day)
);

create table if not exists velmbot_activity (
  id text primary key,
  user_id text not null references "user"("id") on delete cascade,
  surface text not null check (surface in ('owner','customer')),
  conversation_id text references velmbot_conversations(id) on delete set null,
  status text not null check (status in ('completed','failed')),
  route_mode text not null default 'team',
  selected_agents jsonb not null default '[]'::jsonb,
  completed_agents jsonb not null default '[]'::jsonb,
  failed_agents jsonb not null default '[]'::jsonb,
  model_calls integer not null default 0,
  model_provider text not null default '',
  error text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists velmbot_activity_created
  on velmbot_activity(created_at desc);
create index if not exists velmbot_activity_user_surface
  on velmbot_activity(user_id, surface, created_at desc);
