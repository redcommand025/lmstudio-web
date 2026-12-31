-- Roleplay Natural Conversation features (v2.6.0):
-- Adds jsonb columns for per-chat natural state (settings, scene presence, relationships, last decision)
-- and per-group default natural settings. Existing per-user RLS policies (auth.uid() = user_id)
-- on public.rp_chats and public.rp_groups automatically enforce row access for these columns.
-- Idempotent: safe to re-run.

alter table public.rp_chats
  add column if not exists natural_state jsonb not null default '{}'::jsonb;

alter table public.rp_groups
  add column if not exists natural_settings jsonb not null default '{}'::jsonb;
