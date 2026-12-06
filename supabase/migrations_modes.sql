-- Mode menu (last mode) + ComfyUI (images) mode. SillyTavern mode is the real SillyTavern app run by the helper, so it needs no tables. Applied after schema.sql and migrations_agent.sql. Safe to re-run.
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
