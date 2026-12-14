-- Month-end close: a sign-off per project and billing period, and a materiality threshold per project.
--
-- A sign-off records who confirmed a period's numbers, when, with an optional note, and the numbers themselves as
-- they were (snapshot), so a later run that changes them shows as "changed since sign-off". Sign-offs are only ever
-- added: signing again adds a row, and the latest one counts. They go with the project or the organization.
--
-- Materiality: findings whose amount is below it are folded into one line in the dashboard (never hidden from
-- exports, never deleted, never resolved automatically). In minor units of the project's currency; 0 folds nothing.

alter table projects add column materiality_minor bigint not null default 0 check (materiality_minor >= 0);

create table period_signoffs (
  id uuid primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  period_start timestamptz not null,
  period_end timestamptz not null,
  currency text not null,
  signed_by uuid references users(id) on delete set null,
  signed_at timestamptz not null default now(),
  note text check (note is null or length(note) <= 2000),
  snapshot jsonb not null
);
create index period_signoffs_by_period on period_signoffs (project_id, period_start, period_end, signed_at desc);
alter table period_signoffs enable row level security;
create policy tenant on period_signoffs using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert on period_signoffs to hub_app;
