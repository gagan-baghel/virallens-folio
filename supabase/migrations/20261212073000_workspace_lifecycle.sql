begin;
create table public.pending_replacements (
  staged text primary key references public.documents on delete cascade,
  target text not null unique references public.documents on delete cascade,
  version integer not null,
  check (target <> staged)
);
create table public.demo_workspaces (
  owner integer primary key references public.accounts on delete cascade,
  expires bigint not null
);
create index demo_expiry on public.demo_workspaces(expires);
alter table public.pending_replacements enable row level security;
alter table public.demo_workspaces enable row level security;
revoke all on public.pending_replacements, public.demo_workspaces from public, anon, authenticated;
grant all on public.pending_replacements, public.demo_workspaces to service_role;

-- Only accounts explicitly marked temporary at creation are eligible for deletion.
create function public.folio_prune_demos() returns void
language plpgsql set search_path = '' as $$
declare
  candidate integer;
  cutoff bigint := (extract(epoch from now()) * 1000)::bigint;
begin
  for candidate in select owner from public.demo_workspaces where expires <= cutoff order by expires limit 50 loop
    if pg_try_advisory_xact_lock(candidate::bigint)
      and exists(select 1 from public.demo_workspaces where owner=candidate and expires<=cutoff)
      and not exists(select 1 from public.sessions where owner=candidate and expires>cutoff) then
      delete from public.demo_workspaces where owner=candidate and expires<=cutoff;
      if found then
        insert into public.storage_cleanup(path, available_at, expires)
          select object_path, cutoff, uploaded_expiry from public.documents where owner=candidate
          union all
          select object_path, cutoff, expires from public.uploads where owner=candidate and document is null
          on conflict(path) do nothing;
        delete from public.chats where owner=candidate;
        delete from public.accounts where id=candidate;
      end if;
    end if;
  end loop;
end;
$$;
revoke execute on function public.folio_prune_demos() from public, anon, authenticated;
select cron.schedule('folio-prune-demos', '17 * * * *', 'select public.folio_prune_demos()');
commit;
