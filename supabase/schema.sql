-- LM Studio Web — Supabase schema + Row Level Security
-- Paste this whole file into the Supabase SQL editor and click "Run":
-- https://supabase.com/dashboard/project/dqdktavmuhvntftrjqgi/sql/new
-- Safe to re-run.

create extension if not exists pgcrypto;

-- Conversations -------------------------------------------------------------
create table if not exists public.conversations (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  title       text not null default 'New chat',
  model       text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists conversations_user_updated_idx
  on public.conversations (user_id, updated_at desc);

-- Messages ------------------------------------------------------------------
create table if not exists public.messages (
  id               uuid primary key default gen_random_uuid(),
  conversation_id  uuid not null references public.conversations(id) on delete cascade,
  user_id          uuid not null default auth.uid() references auth.users(id) on delete cascade,
  role             text not null check (role in ('system','user','assistant')),
  content          text not null default '',
  model            text,
  created_at       timestamptz not null default now()
);
create index if not exists messages_conversation_created_idx
  on public.messages (conversation_id, created_at);

-- Per-user settings (rig URL, optional token, preferences) -------------------
create table if not exists public.user_settings (
  user_id        uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  server_url     text,
  api_token      text,
  system_prompt  text,
  default_model  text,
  temperature    real default 0.7,
  updated_at     timestamptz not null default now()
);

-- Keep conversations.updated_at fresh ---------------------------------------
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists conversations_touch on public.conversations;
create trigger conversations_touch before update on public.conversations
  for each row execute function public.touch_updated_at();

drop trigger if exists user_settings_touch on public.user_settings;
create trigger user_settings_touch before update on public.user_settings
  for each row execute function public.touch_updated_at();

create or replace function public.bump_conversation()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update public.conversations set updated_at = now() where id = new.conversation_id;
  return new;
end $$;

drop trigger if exists messages_bump_conversation on public.messages;
create trigger messages_bump_conversation after insert on public.messages
  for each row execute function public.bump_conversation();

-- Row Level Security --------------------------------------------------------
alter table public.conversations enable row level security;
alter table public.messages      enable row level security;
alter table public.user_settings enable row level security;

drop policy if exists "own conversations" on public.conversations;
create policy "own conversations" on public.conversations
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "own messages" on public.messages;
create policy "own messages" on public.messages
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.conversations c
                where c.id = conversation_id and c.user_id = (select auth.uid()))
  );

drop policy if exists "own settings" on public.user_settings;
create policy "own settings" on public.user_settings
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- Agent mode additions (applied after schema.sql). Safe to re-run.
alter table public.conversations add column if not exists mode text not null default 'chat';
alter table public.conversations drop constraint if exists conversations_mode_check;
alter table public.conversations add constraint conversations_mode_check check (mode in ('chat','agent','comfy'));
create index if not exists conversations_user_mode_updated_idx on public.conversations (user_id, mode, updated_at desc);

alter table public.messages drop constraint if exists messages_role_check;
alter table public.messages add constraint messages_role_check check (role in ('system','user','assistant','tool'));
alter table public.messages add column if not exists tool_calls jsonb;
alter table public.messages add column if not exists tool_call_id text;
alter table public.messages add column if not exists name text;
alter table public.messages add column if not exists meta jsonb;

alter table public.user_settings add column if not exists agent_url text;
alter table public.user_settings add column if not exists agent_token text;
alter table public.user_settings add column if not exists agent_prefs jsonb not null default '{}'::jsonb;

-- Per-conversation agent options (skill overrides, etc.)
alter table public.conversations add column if not exists agent_settings jsonb not null default '{}'::jsonb;


-- Only signed-in users get table access; anonymous gets nothing.
revoke all on public.conversations, public.messages, public.user_settings from anon;
grant select, insert, update, delete on public.conversations, public.messages, public.user_settings to authenticated;

notify pgrst, 'reload schema';

-- Rig-side runs (helper v1.2.0+): live status and "finished, not seen yet" for sidebar dots on every device.
alter table public.conversations add column if not exists run_status text;
alter table public.conversations add column if not exists unseen boolean not null default false;

-- Run-status flags (and other bookkeeping) must not reorder the sidebar: only real edits bump updated_at.
create or replace function public.touch_conversation()
returns trigger language plpgsql as $$
begin
  if row(new.title, new.model, new.mode, new.agent_settings) is distinct from row(old.title, old.model, old.mode, old.agent_settings) then
    new.updated_at = now();
  end if;
  return new;
end $$;
drop trigger if exists conversations_touch on public.conversations;
create trigger conversations_touch before update on public.conversations
  for each row execute function public.touch_conversation();

-- Model load settings + effort (helper v1.2.2+ / site 20261204e)
alter table public.user_settings add column if not exists model_load_prefs jsonb not null default '{}'::jsonb;
alter table public.user_settings add column if not exists default_effort text;
alter table public.conversations add column if not exists effort text;
notify pgrst, 'reload schema';

-- Message actions (site 20261204h): alternate versions + edits.
-- Messages in the visible thread have archived = false. Replaced replies / edited prompts are kept as archived
-- "branches": every row of a branch shares branch_id, and fork_after is the id of the message the branch followed
-- (null = the start of the chat). Switching versions just flips archived on the affected rows. RLS is unchanged:
-- the existing "own messages" policy already covers update and delete.
alter table public.messages add column if not exists archived boolean not null default false;
alter table public.messages add column if not exists branch_id uuid;
alter table public.messages add column if not exists fork_after uuid;
create index if not exists messages_conv_archived_idx on public.messages (conversation_id, archived, created_at);
notify pgrst, 'reload schema';
-- Long chats + memory (site 20261205c / helper 1.2.4): summary checkpoints and cross-chat memory.
-- A summary checkpoint covers the visible thread up to and including upto_message_id. It is only used while that
-- message is still in the visible thread and `covered` still equals its position, so edits, retries and deletes
-- before it invalidate it automatically (the full history is never changed by compaction).
create table if not exists public.context_summaries (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null default auth.uid() references auth.users(id) on delete cascade,
  conversation_id  uuid not null references public.conversations(id) on delete cascade,
  upto_message_id  uuid not null,
  upto_created_at  timestamptz,
  covered          integer not null default 0,
  summary          text not null,
  tokens           integer,
  model            text,
  prev_id          uuid,
  created_at       timestamptz not null default now()
);
create index if not exists context_summaries_conv_idx on public.context_summaries (conversation_id, created_at desc);

-- Per-user memory: short durable facts injected into chats and tasks (Settings → Memory).
create table if not exists public.memories (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null default auth.uid() references auth.users(id) on delete cascade,
  content          text not null check (char_length(content) between 1 and 500),
  enabled          boolean not null default true,
  source           text not null default 'user' check (source in ('user','model','suggested')),
  conversation_id  uuid references public.conversations(id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index if not exists memories_user_idx on public.memories (user_id, created_at desc);
drop trigger if exists memories_touch on public.memories;
create trigger memories_touch before update on public.memories for each row execute function public.touch_updated_at();

alter table public.user_settings add column if not exists context_prefs jsonb not null default '{}'::jsonb;

alter table public.context_summaries enable row level security;
alter table public.memories enable row level security;
drop policy if exists "own summaries" on public.context_summaries;
create policy "own summaries" on public.context_summaries
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (
    user_id = (select auth.uid())
    and exists (select 1 from public.conversations c where c.id = conversation_id and c.user_id = (select auth.uid()))
  );
drop policy if exists "own memories" on public.memories;
create policy "own memories" on public.memories
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));
revoke all on public.context_summaries, public.memories from anon;
grant select, insert, update, delete on public.context_summaries, public.memories to authenticated;
notify pgrst, 'reload schema';

-- ===== Modes: last mode + ComfyUI (same as migrations_modes.sql) =====
alter table public.conversations drop constraint if exists conversations_mode_check;
alter table public.conversations add constraint conversations_mode_check check (mode in ('chat','agent','comfy'));

alter table public.user_settings add column if not exists last_mode text;
alter table public.user_settings add column if not exists comfy_prefs jsonb not null default '{}'::jsonb;

-- ComfyUI: one row per queued prompt (params + small thumbnail / ComfyUI /view references), and saved workflows.
create table if not exists public.comfy_generations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  prompt_id text,
  client_id text,
  status text not null default 'queued' check (status in ('queued','running','done','error','interrupted')),
  params jsonb not null default '{}'::jsonb,
  workflow jsonb,
  images jsonb not null default '[]'::jsonb,   -- [{ filename, subfolder, type }]
  thumb text,                                  -- small data URL of the first image
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists comfy_generations_conv_idx on public.comfy_generations (conversation_id, created_at);
create index if not exists comfy_generations_pending_idx on public.comfy_generations (user_id, status) where status in ('queued','running');

create table if not exists public.comfy_workflows (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null default 'Workflow',
  workflow jsonb not null,
  fields jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists comfy_workflows_user_idx on public.comfy_workflows (user_id);

do $$
declare t text;
begin
  foreach t in array array['comfy_generations','comfy_workflows'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "own rows" on public.%I', t);
    execute format('create policy "own rows" on public.%I for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()))', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;

-- A generation must belong to one of the user's own conversations.
drop policy if exists "own rows" on public.comfy_generations;
create policy "own rows" on public.comfy_generations for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()) and exists (select 1 from public.conversations c where c.id = conversation_id and c.user_id = (select auth.uid())));

notify pgrst, 'reload schema';

-- ComfyUI sidebar gallery (same as migrations_gallery.sql)
alter table public.comfy_generations add column if not exists favorited boolean not null default false;
create index if not exists comfy_generations_user_created_idx
  on public.comfy_generations (user_id, created_at desc);
create index if not exists comfy_generations_user_fav_idx
  on public.comfy_generations (user_id, created_at desc) where favorited;
notify pgrst, 'reload schema';
