create table public.rate_limits (
  key text not null,
  window_start timestamptz not null,
  hits integer not null default 0,
  primary key (key, window_start)
);

alter table public.rate_limits enable row level security;
-- Keine Policies: nur die Edge Function (service_role) kommt heran
revoke all on public.rate_limits from anon, authenticated;
grant all on public.rate_limits to service_role;

create or replace function public.check_rate_limit(
  p_key text,
  p_limit integer,
  p_window_seconds integer
)
returns table (allowed boolean, retry_after integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_window timestamptz;
  v_hits integer;
begin
  v_window := to_timestamp(
    floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds
  );

  insert into public.rate_limits as r (key, window_start, hits)
  values (p_key, v_window, 1)
  on conflict (key, window_start)
  do update set hits = r.hits + 1
  returning r.hits into v_hits;

  -- Gelegentlich alte Zeilen aufräumen
  if random() < 0.02 then
    delete from public.rate_limits
    where window_start < now() - interval '1 day';
  end if;

  allowed := v_hits <= p_limit;
  retry_after := greatest(
    1,
    ceil(extract(epoch from (
      v_window + make_interval(secs => p_window_seconds) - now()
    )))::integer
  );
  return next;
end;
$$;

revoke all on function public.check_rate_limit(text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, integer, integer)
  to service_role;