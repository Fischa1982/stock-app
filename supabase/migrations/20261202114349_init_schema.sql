-- Stammdaten der Aktien
create table public.stocks (
  id bigint generated always as identity primary key,
  symbol text not null unique,          -- z. B. VOW3.DE
  name text,
  exchange text,
  currency text,
  created_at timestamptz not null default now()
);

-- Kurse (Rohdaten, jeder Abruf ein Eintrag)
create table public.price_snapshots (
  id bigint generated always as identity primary key,
  stock_id bigint not null references public.stocks (id) on delete cascade,
  price numeric not null check (price > 0),
  currency text,
  yahoo_trailing_pe numeric,            -- zur Gegenprobe
  fetched_at timestamptz not null default now()
);
create index price_snapshots_stock_time_idx
  on public.price_snapshots (stock_id, fetched_at desc);

-- Kennzahlen aus den Berichten (Rohdaten)
create table public.fundamentals (
  id bigint generated always as identity primary key,
  stock_id bigint not null references public.stocks (id) on delete cascade,
  period_type text not null check (period_type in ('annual', 'ttm')),
  period_end date not null,
  net_income_common numeric,
  diluted_eps numeric,
  diluted_shares numeric,
  currency text,
  fetched_at timestamptz not null default now(),
  unique (stock_id, period_type, period_end)
);

-- KGV wird in der View berechnet, nicht gespeichert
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
  p.yahoo_trailing_pe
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

-- Sicherheit: RLS an, Lesezugriff für die Webseite
alter table public.stocks enable row level security;
alter table public.price_snapshots enable row level security;
alter table public.fundamentals enable row level security;

create policy "stocks lesbar" on public.stocks
  for select to anon, authenticated using (true);
create policy "price_snapshots lesbar" on public.price_snapshots
  for select to anon, authenticated using (true);
create policy "fundamentals lesbar" on public.fundamentals
  for select to anon, authenticated using (true);

-- Zugriffsrechte ausdrücklich vergeben (Auto-Expose ist aus)
grant select on public.stocks, public.price_snapshots,
  public.fundamentals, public.pe_ratio to anon, authenticated;
grant all on public.stocks, public.price_snapshots,
  public.fundamentals to service_role;
grant select on public.pe_ratio to service_role;