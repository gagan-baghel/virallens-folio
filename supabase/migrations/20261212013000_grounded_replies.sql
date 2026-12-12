create table if not exists public.turn_replies (
  turn integer primary key references public.turns on delete cascade,
  reply text not null
);
alter table public.turn_replies enable row level security;
revoke all on table public.turn_replies from public, anon, authenticated;
grant all on table public.turn_replies to service_role;
