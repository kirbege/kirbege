-- Unusual usage: a customer whose recorded usage stopped, fell by more than half, or tripled from the previous
-- period. Your records and the provider can agree while both are wrong (usage no longer recorded at all); this is
-- the check that sees it. One row per customer, kind and period, so each is alerted once.
create table usage_anomalies (
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  period_start timestamptz not null,
  period_end timestamptz not null,
  customer text not null,
  kind text not null check (kind in ('stopped', 'dropped', 'spiked')),
  previous text not null,
  current text not null,
  change_pct integer,
  first_run_id uuid not null,
  detected_at timestamptz not null default now(),
  primary key (project_id, period_start, period_end, customer, kind)
);
alter table usage_anomalies enable row level security;
create policy tenant on usage_anomalies using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert, delete on usage_anomalies to hub_app;
