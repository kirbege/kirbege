-- Drills of usage reporting kept in the hub (`kirbege drill --upload`): the scorecard only. For each scenario its
-- verdict, the units that differed added up over customers, how many customers, and what `check` named. No customer
-- identifier, event or recording: core's parseDrillScorecard keeps only its own fields before a row is written.
-- A drill is a test of the reporting code against the provider's rules as modelled, never a finding about an invoice.
-- Rows are only ever added: the application role cannot change or delete one. They go with their project, their
-- organization, or the organization's retention (purgeExpired).
create table drill_runs (
  id uuid primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  period_start timestamptz not null,
  period_end timestamptz not null,
  provider text check (provider ~ '^[a-z0-9_-]{1,40}$'),
  commit_sha text check (commit_sha ~ '^[0-9a-f]{7,64}$'),
  ref_name text check (length(ref_name) between 1 and 200),
  scenarios integer not null check (scenarios >= 0),
  differing integer not null check (differing >= 0),
  not_run integer not null check (not_run >= 0),
  -- The baseline against the application's own record of usage; null when the drill had none.
  ledger_differs boolean,
  scorecard jsonb not null,
  content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  cli_version text check (length(cli_version) <= 40),
  generated_at timestamptz not null,
  uploaded_at timestamptz not null default now(),
  unique (project_id, content_sha256)
);
create index drill_runs_by_project on drill_runs (project_id, generated_at desc);
alter table drill_runs enable row level security;
create policy tenant on drill_runs using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert on drill_runs to hub_app;
