-- Agent mode additions (applied after schema.sql). Safe to re-run.
alter table public.conversations add column if not exists mode text not null default 'chat';
alter table public.conversations drop constraint if exists conversations_mode_check;
alter table public.conversations add constraint conversations_mode_check check (mode in ('chat','agent','comfy')); -- 'comfy' added by migrations_modes.sql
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

notify pgrst, 'reload schema';
