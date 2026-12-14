-- CI uploads without a stored token (ci-identity.ts). A trust rule says which GitHub or GitLab repository, and
-- optionally which ref or environment, may exchange its CI's short-lived ID token for a project token. The
-- repository's id and its owner's id are pinned at the first exchange, so a re-created repository of the same name
-- does not match.
create table ci_trust_rules (
  id uuid primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  provider text not null check (provider in ('github', 'gitlab')),
  issuer text not null check (issuer ~ '^https://' and length(issuer) <= 200),
  repository text not null check (length(repository) between 3 and 255),
  repository_id text check (length(repository_id) <= 64),
  owner_id text check (length(owner_id) <= 64),
  ref text check (length(ref) <= 255),
  environment text check (length(environment) <= 255),
  scope text not null check (scope in ('read', 'write')),
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index ci_trust_rules_match on ci_trust_rules (issuer, repository);
create index ci_trust_rules_org on ci_trust_rules (org_id);
alter table ci_trust_rules enable row level security;
create policy tenant on ci_trust_rules using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert, update, delete on ci_trust_rules to hub_app;

-- Tokens handed to a CI job expire (CI_TOKEN_TTL_MS) and belong to the rule that let the job in: deleting the rule
-- ends them at once. Tokens people create have no expiry (expires_at null), as before.
alter table api_tokens add column expires_at timestamptz;
alter table api_tokens add column ci_rule_id uuid references ci_trust_rules(id) on delete cascade;
create index api_tokens_expires on api_tokens (expires_at) where expires_at is not null;
