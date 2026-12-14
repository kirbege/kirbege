-- Monitoring: failed runs, missing runs and notification channels.

-- How often each project expects an upload. Null: no missing-run alerts.
alter table projects add column expected_every_hours integer check (expected_every_hours between 1 and 744);
alter table projects add column last_upload_at timestamptz;
-- When the expectation was last set: a gap before it never alerts.
alter table projects add column schedule_set_at timestamptz;
alter table projects add column last_failure_at timestamptz;
-- When the last missing-run and failure alerts went out, so each problem is announced once.
alter table projects add column missed_alerted_at timestamptz;
alter table projects add column failure_alerted_at timestamptz;

-- A run that failed before it could upload a report (reported by `kirbege assure --upload`).
create table run_failures (
  id uuid primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  period_start timestamptz,
  period_end timestamptz,
  message text not null check (length(message) <= 1000),
  cli_version text,
  reported_at timestamptz not null default now()
);
create index run_failures_project on run_failures (project_id, reported_at desc);

-- Where alerts go besides email. The target (a Slack webhook URL) is a credential: it is stored only encrypted
-- (AES-256-GCM with HUB_ENCRYPTION_KEY), and shown masked.
create table notification_channels (
  id uuid primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  kind text not null check (kind in ('slack')),
  name text not null check (length(name) between 1 and 80),
  target_encrypted text not null,
  target_hint text not null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  last_error text,
  last_sent_at timestamptz
);

alter table run_failures enable row level security;
create policy tenant on run_failures using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
alter table notification_channels enable row level security;
create policy tenant on notification_channels using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert, delete on run_failures to hub_app;
grant select, insert, update, delete on notification_channels to hub_app;
