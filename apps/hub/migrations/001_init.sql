-- Kirbege hub schema.
--
-- Tenant isolation: every table holding an organization's data has org_id and a row-level security policy.
-- The application reads and writes tenant data only as role hub_app, inside a transaction that sets
-- app.org_id (see src/db.ts withTenant). The owner role, which bypasses the policies, is used only by the few
-- system queries that must look across organizations (resolving a token or a session, creating an organization).
-- Data minimization: the hub stores reports (discrepancies and their evidence), never provider credentials
-- and never raw usage. Secrets (sessions, sign-in links, API tokens) are stored only as SHA-256 hashes.

-- Roles belong to the whole server, not one database: two hubs (or test databases) migrating at once on the same
-- server can both find no hub_app and both create it. The loser's duplicate is harmless, so it is ignored.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'hub_app') then create role hub_app nologin; end if;
exception when duplicate_object or unique_violation then null;
end $$;
grant hub_app to current_user;

create table organizations (
  id uuid primary key,
  name text not null check (length(name) between 1 and 120),
  plan text not null default 'trial',
  retention_days integer not null default 400 check (retention_days between 30 and 3650),
  created_at timestamptz not null default now()
);

create table users (
  id uuid primary key,
  email text not null unique check (email = lower(email) and length(email) <= 254),
  created_at timestamptz not null default now()
);

create table memberships (
  org_id uuid not null references organizations(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null check (role in ('owner', 'admin', 'member', 'viewer')),
  alerts boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);

create table login_tokens (
  token_hash text primary key,
  email text not null,
  expires_at timestamptz not null,
  used_at timestamptz
);

create table sessions (
  token_hash text primary key,
  user_id uuid not null references users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table projects (
  id uuid primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  name text not null check (length(name) between 1 and 80),
  slug text not null check (slug ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  created_at timestamptz not null default now(),
  unique (org_id, slug)
);

create table api_tokens (
  id uuid primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  name text not null check (length(name) between 1 and 80),
  token_hash text not null unique,
  prefix text not null,
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create table runs (
  id uuid primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  content_hash text not null,
  period_start timestamptz not null,
  period_end timestamptz not null,
  plan text not null,
  currency text not null,
  minor_unit_digits integer not null,
  generated_at timestamptz not null,
  uploaded_at timestamptz not null default now(),
  summary jsonb not null,
  sources jsonb not null,
  customers jsonb not null,
  warnings jsonb not null,
  not_checked jsonb not null,
  new_count integer not null default 0,
  cli_version text,
  unique (project_id, content_hash)
);
create index runs_project_uploaded on runs (project_id, uploaded_at desc);

-- One row per finding per project: its latest evidence, and the status people set on it.
create table discrepancies (
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  id text not null check (id ~ '^disc_[0-9a-f]{16}$'),
  period_start timestamptz not null,
  period_end timestamptz not null,
  category text not null,
  confidence text not null,
  severity text not null,
  customer text not null,
  title text not null,
  expected text not null,
  actual text not null,
  measure text not null,
  units text,
  impact_minor bigint,
  currency text not null,
  direction text not null,
  method text not null,
  evidence jsonb not null,
  first_detected_at timestamptz not null,
  first_run_id uuid not null,
  last_run_id uuid not null,
  last_seen_at timestamptz not null,
  -- False once the latest run for the same period no longer finds it.
  still_detected boolean not null default true,
  status text not null default 'open' check (status in ('open', 'investigating', 'resolved', 'ignored')),
  status_note text check (length(status_note) <= 2000),
  status_by uuid references users(id) on delete set null,
  status_at timestamptz,
  primary key (project_id, id)
);
create index discrepancies_open on discrepancies (project_id, status, still_detected);

-- What each run found, for history.
create table run_findings (
  org_id uuid not null references organizations(id) on delete cascade,
  run_id uuid not null references runs(id) on delete cascade,
  project_id uuid not null,
  discrepancy_id text not null,
  confidence text not null,
  impact_minor bigint,
  is_new boolean not null,
  primary key (run_id, discrepancy_id)
);

create table audit_log (
  id bigint generated always as identity primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  actor_type text not null check (actor_type in ('user', 'token', 'system')),
  actor_id text,
  action text not null,
  target text,
  detail jsonb not null default '{}',
  at timestamptz not null default now()
);
create index audit_org_at on audit_log (org_id, at desc);

-- Row-level security on every tenant table.
do $$
declare t text;
begin
  foreach t in array array['memberships', 'projects', 'api_tokens', 'runs', 'discrepancies', 'run_findings', 'audit_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format($p$create policy tenant on %I using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
      with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid)$p$, t);
  end loop;
end $$;

alter table organizations enable row level security;
create policy tenant on organizations using (id = nullif(current_setting('app.org_id', true), '')::uuid);

-- A tenant sees only the users who are members of it.
alter table users enable row level security;
create policy tenant on users using (exists (
  select 1 from memberships m where m.user_id = users.id and m.org_id = nullif(current_setting('app.org_id', true), '')::uuid
));

grant select, update on organizations to hub_app;
grant select, insert, update, delete on memberships, projects, api_tokens, runs, discrepancies, run_findings to hub_app;
grant select, insert on audit_log to hub_app;
grant select on users to hub_app;
