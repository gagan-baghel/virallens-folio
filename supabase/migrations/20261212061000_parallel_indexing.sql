create or replace function public.folio_kick_indexer() returns void
language plpgsql set search_path = '' as $$
declare
  endpoint text;
  secret text;
  epoch_ms bigint := (extract(epoch from clock_timestamp())*1000)::bigint;
  free_slots integer;
  waiting integer;
  workers integer;
begin
  if not pg_try_advisory_xact_lock(-437101) then return; end if;

  select 2 - count(*) filter (where lease_until > epoch_ms),
         count(*) filter (where available_at <= epoch_ms and lease_until <= epoch_ms)
  into free_slots, waiting from public.index_jobs;

  workers := least(greatest(free_slots, 0), waiting);
  if workers = 0 and (
    exists(select 1 from public.uploads u join storage.objects o on o.bucket_id='folio-pdfs' and o.name=u.object_path where u.document is null)
    or exists(select 1 from public.storage_cleanup where available_at <= epoch_ms)
    or exists(select 1 from public.uploads where expires <= epoch_ms)
  ) then
    workers := 1;
  end if;
  if workers = 0 then return; end if;

  select decrypted_secret into endpoint from vault.decrypted_secrets where name = 'folio_index_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'folio_index_secret';
  if endpoint is null or secret is null then return; end if;

  for slot in 1..workers loop
    perform net.http_post(url := endpoint, headers := jsonb_build_object('Authorization','Bearer ' || secret,
      'Content-Type','application/json'), body := '{}'::jsonb, timeout_milliseconds := 45000);
  end loop;
end;
$$;
revoke execute on function public.folio_kick_indexer() from public, anon, authenticated;
