-- Roleplay Separate Character Chats (v2.9.0):
-- Adds per-(chat, character) private chat metadata/summary (rp_private_chats) and
-- private perspective log entries (rp_private_messages: perceptions, private thoughts,
-- discarded drafts, recalled memories, and posted replies).
-- Idempotent: safe to re-run. All tables enforce per-user RLS (auth.uid() = user_id).

create table if not exists public.rp_private_chats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  chat_id uuid not null references public.rp_chats(id) on delete cascade,
  character_id uuid not null,
  summary text not null default '',
  summary_up_to_seq int not null default -1,
  seeded_up_to_seq int not null default -1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (chat_id, character_id)
);

create index if not exists rp_private_chats_chat_idx
  on public.rp_private_chats(chat_id, character_id);
create index if not exists rp_private_chats_user_idx
  on public.rp_private_chats(user_id);

alter table public.rp_private_chats enable row level security;
drop policy if exists rp_private_chats_own on public.rp_private_chats;
create policy rp_private_chats_own on public.rp_private_chats
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
grant select, insert, update, delete on public.rp_private_chats to authenticated;

create table if not exists public.rp_private_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  chat_id uuid not null references public.rp_chats(id) on delete cascade,
  character_id uuid not null,
  seq int not null default 0,
  kind text not null default 'perception',
  main_msg_id uuid,
  speaker_name text not null default '',
  content text not null default '',
  thought text not null default '',
  drafts jsonb not null default '[]'::jsonb,
  recalled_memories jsonb not null default '[]'::jsonb,
  extra jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists rp_private_messages_chat_char_seq_idx
  on public.rp_private_messages(chat_id, character_id, seq);
create index if not exists rp_private_messages_user_idx
  on public.rp_private_messages(user_id);
create index if not exists rp_private_messages_main_msg_idx
  on public.rp_private_messages(chat_id, character_id, main_msg_id);

alter table public.rp_private_messages enable row level security;
drop policy if exists rp_private_messages_own on public.rp_private_messages;
create policy rp_private_messages_own on public.rp_private_messages
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);
grant select, insert, update, delete on public.rp_private_messages to authenticated;
