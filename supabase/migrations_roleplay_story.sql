-- Roleplay Story Mode & Character Minds (v2.7.0):
-- Adds story_state jsonb on rp_chats (scene header, needs config, per-character private spaces,
-- goals, secrets, mood, beliefs, knowledge files, story state, perception states, settings)
-- and dedicated rp_character_memories table for scalable per-character episodic memories.
-- Idempotent: safe to re-run. All tables enforce per-user RLS (auth.uid() = user_id).

alter table public.rp_chats
  add column if not exists story_state jsonb not null default '{}'::jsonb;

create table if not exists public.rp_character_memories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  chat_id uuid not null references public.rp_chats(id) on delete cascade,
  character_id uuid not null,
  content text not null default '',
  importance real not null default 0.5,
  tags text[] not null default '{}',
  turn_created int not null default 0,
  last_recalled_turn int not null default 0,
  source text not null default 'witnessed',
  faded boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists rp_char_memories_chat_char_idx
  on public.rp_character_memories(chat_id, character_id, importance desc, turn_created desc);
create index if not exists rp_char_memories_user_idx
  on public.rp_character_memories(user_id);

alter table public.rp_character_memories enable row level security;
drop policy if exists rp_character_memories_own on public.rp_character_memories;
create policy rp_character_memories_own on public.rp_character_memories
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
grant select, insert, update, delete on public.rp_character_memories to authenticated;
