-- Roleplay mode (v2.5.0): characters, personas, lorebooks & entries, groups, rp_chats, rp_messages, rp_presets.
-- Idempotent migration: safe to re-run. All tables enforce per-user RLS (auth.uid() = user_id).

create table if not exists public.rp_characters (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null default 'Unnamed',
  avatar text not null default '',
  description text not null default '',
  personality text not null default '',
  scenario text not null default '',
  first_mes text not null default '',
  alternate_greetings jsonb not null default '[]'::jsonb,
  mes_example text not null default '',
  system_prompt text not null default '',
  post_history_instructions text not null default '',
  creator_notes text not null default '',
  tags text[] not null default '{}',
  depth_prompt jsonb not null default '{"prompt":"","depth":4,"role":"system"}'::jsonb,
  talkativeness real not null default 0.5,
  favorite boolean not null default false,
  embedded_lorebook_id uuid,
  card_meta jsonb not null default '{}'::jsonb,
  sealed boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists rp_characters_user_updated_idx on public.rp_characters(user_id, updated_at desc);

create table if not exists public.rp_personas (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null default 'User',
  avatar text not null default '',
  description text not null default '',
  position text not null default 'in_prompt',
  depth int not null default 2,
  role text not null default 'system',
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists rp_personas_user_updated_idx on public.rp_personas(user_id, updated_at desc);

create table if not exists public.rp_lorebooks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null default 'Untitled Lorebook',
  description text not null default '',
  scope text not null default 'global', -- global | character | chat | persona
  character_id uuid,
  chat_id uuid,
  persona_id uuid,
  scan_depth int not null default 4,
  token_budget int not null default 1024,
  recursive boolean not null default true,
  max_recursion int not null default 5,
  case_sensitive boolean not null default false,
  match_whole_words boolean not null default false,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists rp_lorebooks_user_updated_idx on public.rp_lorebooks(user_id, updated_at desc);

create table if not exists public.rp_lorebook_entries (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  lorebook_id uuid not null references public.rp_lorebooks(id) on delete cascade,
  uid int not null default 0,
  comment text not null default '',
  keys text[] not null default '{}',
  secondary_keys text[] not null default '{}',
  selective boolean not null default false,
  selective_logic text not null default 'AND_ANY',
  regex boolean not null default false,
  case_sensitive boolean,
  match_whole_words boolean,
  constant boolean not null default false,
  enabled boolean not null default true,
  probability int not null default 100,
  use_probability boolean not null default true,
  insertion_order int not null default 100,
  position text not null default 'before_char',
  depth int not null default 4,
  role text not null default 'system',
  scan_depth int,
  prevent_recursion boolean not null default false,
  exclude_recursion boolean not null default false,
  delay_until_recursion boolean not null default false,
  grp text not null default '',
  group_weight int not null default 100,
  group_override boolean not null default false,
  sticky int not null default 0,
  cooldown int not null default 0,
  delay int not null default 0,
  content text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists rp_lorebook_entries_book_idx on public.rp_lorebook_entries(lorebook_id, insertion_order desc);
create index if not exists rp_lorebook_entries_user_idx on public.rp_lorebook_entries(user_id);

create table if not exists public.rp_groups (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null default 'New Group',
  avatar text not null default '',
  members jsonb not null default '[]'::jsonb, -- [{character_id, muted, talkativeness}]
  activation_strategy text not null default 'natural', -- natural | list | manual | pooled
  auto_mode boolean not null default false,
  auto_delay_ms int not null default 3500,
  join_mode text not null default 'swap', -- swap | join
  scenario_override text not null default '',
  allow_self_response boolean not null default false,
  favorite boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists rp_groups_user_updated_idx on public.rp_groups(user_id, updated_at desc);

create table if not exists public.rp_chats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'New Story',
  character_id uuid references public.rp_characters(id) on delete set null,
  group_id uuid references public.rp_groups(id) on delete set null,
  persona_id uuid references public.rp_personas(id) on delete set null,
  parent_chat_id uuid references public.rp_chats(id) on delete set null,
  branch_from_msg_id uuid,
  author_note jsonb not null default '{"text":"","depth":4,"frequency":1,"role":"system"}'::jsonb,
  summary text not null default '',
  summary_up_to_id uuid,
  summary_settings jsonb not null default '{"auto":true,"every":12,"position":"in_system","depth":4}'::jsonb,
  memory_notes jsonb not null default '[]'::jsonb,
  timed_state jsonb not null default '{"sticky":{},"cooldown":{}}'::jsonb,
  active_lorebook_ids uuid[] not null default '{}',
  template_preset text not null default 'chat_completion',
  sampler_preset text not null default 'default',
  sampler_override jsonb not null default '{}'::jsonb,
  model text not null default '',
  sealed boolean not null default false,
  run_status text not null default 'idle',
  unseen boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists rp_chats_user_updated_idx on public.rp_chats(user_id, updated_at desc);
create index if not exists rp_chats_char_idx on public.rp_chats(character_id);
create index if not exists rp_chats_group_idx on public.rp_chats(group_id);

create table if not exists public.rp_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  chat_id uuid not null references public.rp_chats(id) on delete cascade,
  role text not null default 'assistant', -- user | assistant | system
  speaker_id uuid,
  speaker_name text not null default '',
  swipes jsonb not null default '[""]'::jsonb,
  swipe_id int not null default 0,
  hidden boolean not null default false,
  pinned boolean not null default false,
  is_system boolean not null default false,
  extra jsonb not null default '{}'::jsonb,
  seq int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists rp_messages_chat_seq_idx on public.rp_messages(chat_id, seq asc, created_at asc);
create index if not exists rp_messages_user_idx on public.rp_messages(user_id);

create table if not exists public.rp_presets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null default 'sampler', -- sampler | template | system | prefs
  name text not null default 'Custom',
  data jsonb not null default '{}'::jsonb,
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists rp_presets_user_kind_idx on public.rp_presets(user_id, kind);

-- Enable RLS, create per-user policies, and grant table access to authenticated role.
do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'rp_characters',
    'rp_personas',
    'rp_lorebooks',
    'rp_lorebook_entries',
    'rp_groups',
    'rp_chats',
    'rp_messages',
    'rp_presets'
  ] loop
    execute format('alter table public.%I enable row level security', tbl);
    execute format('drop policy if exists %I on public.%I', tbl || '_own', tbl);
    execute format(
      'create policy %I on public.%I for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id)',
      tbl || '_own', tbl
    );
    execute format('grant select, insert, update, delete on public.%I to authenticated', tbl);
  end loop;
end $$;
