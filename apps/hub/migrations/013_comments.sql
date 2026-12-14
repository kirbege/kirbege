-- A conversation on each finding: who found what, what was tried. Plain text, kept with the finding (deleted with it,
-- or with the organization), tenant-isolated like every other table.
create table finding_comments (
  id uuid primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null,
  discrepancy_id text not null,
  user_id uuid references users(id) on delete set null,
  body text not null check (length(body) between 1 and 4000),
  created_at timestamptz not null default now(),
  foreign key (project_id, discrepancy_id) references discrepancies(project_id, id) on delete cascade
);
create index finding_comments_by_finding on finding_comments (project_id, discrepancy_id, created_at);
alter table finding_comments enable row level security;
create policy tenant on finding_comments using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert on finding_comments to hub_app;
