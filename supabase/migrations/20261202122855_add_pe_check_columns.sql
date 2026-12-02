-- Prüfergebnis pro Kurs-Snapshot speichern
alter table public.price_snapshots
  add column if not exists pe_calculated numeric,
  add column if not exists pe_deviation_pct numeric,
  add column if not exists pe_check text
    check (pe_check in ('ok', 'warnung', 'nicht prüfbar'));

-- View neu aufbauen (liest die gespeicherten Prüfwerte)
drop view if exists public.pe_ratio;

create view public.pe_ratio
with (security_invoker = true) as
select
  s.id as stock_id,
  s.symbol,
  s.name,
  p.price,
  p.currency as price_currency,
  p.fetched_at as price_fetched_at,
  f.period_end as eps_period_end,
  f.diluted_eps,
  f.currency as eps_currency,
  case
    when f.diluted_eps > 0
     and (p.currency is null or f.currency is null or p.currency = f.currency)
    then round(p.price / f.diluted_eps, 2)
  end as pe_ratio,
  p.yahoo_trailing_pe,
  p.pe_deviation_pct,
  p.pe_check
from public.stocks s
left join lateral (
  select * from public.price_snapshots ps
  where ps.stock_id = s.id
  order by ps.fetched_at desc
  limit 1
) p on true
left join lateral (
  select * from public.fundamentals fu
  where fu.stock_id = s.id and fu.period_type = 'ttm'
  order by fu.period_end desc
  limit 1
) f on true;

grant select on public.pe_ratio to anon, authenticated, service_role;