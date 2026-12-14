-- Audit chain checkpoints: after a check from the start finds the chain intact, its end is recorded, so a
-- page view checks only the entries written since. A full check still runs daily and on request. Insert-only.
create table audit_checkpoints (
  id bigint generated always as identity primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  last_id bigint not null,
  last_hash text not null check (last_hash ~ '^[0-9a-f]{64}$'),
  entries integer not null,
  unchained integer not null,
  verified_at timestamptz not null default now()
);
create index audit_checkpoints_org on audit_checkpoints (org_id, id desc);
alter table audit_checkpoints enable row level security;
create policy tenant on audit_checkpoints using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert on audit_checkpoints to hub_app;
