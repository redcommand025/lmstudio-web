-- ComfyUI sidebar gallery: favorite flag + user-wide index. Safe to re-run.
alter table public.comfy_generations add column if not exists favorited boolean not null default false;
create index if not exists comfy_generations_user_created_idx
  on public.comfy_generations (user_id, created_at desc);
create index if not exists comfy_generations_user_fav_idx
  on public.comfy_generations (user_id, created_at desc) where favorited;
notify pgrst, 'reload schema';
