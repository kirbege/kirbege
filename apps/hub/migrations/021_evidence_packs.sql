-- Evidence packs kept in the hub (opt-in: `kirbege assure --upload --evidence <dir> --upload-evidence`).
-- One pack per run and customer: the Markdown summary and that customer's usage events as CSV, exactly as the CLI
-- wrote them. The hub checks the CSV against the SHA-256 the pack states and stores both hashes. Packs are only ever
-- added: the application role cannot change or delete one; they go with their run (retention) or project.
-- They hold usage events, which reports never do, so they are uploaded only when asked for.
create table evidence_packs (
  id uuid primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  run_id uuid not null references runs(id) on delete cascade,
  customer text not null check (length(customer) between 1 and 200),
  period_start timestamptz not null,
  period_end timestamptz not null,
  markdown text not null,
  events_csv text not null,
  events_sha256 text not null check (events_sha256 ~ '^[0-9a-f]{64}$'),
  markdown_sha256 text not null check (markdown_sha256 ~ '^[0-9a-f]{64}$'),
  bytes integer not null,
  uploaded_at timestamptz not null default now(),
  unique (run_id, customer)
);
create index evidence_packs_by_customer on evidence_packs (project_id, customer, period_start desc);
alter table evidence_packs enable row level security;
create policy tenant on evidence_packs using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert on evidence_packs to hub_app;
