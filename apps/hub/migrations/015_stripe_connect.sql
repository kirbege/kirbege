-- Connect Stripe with OAuth (a Stripe App with read-only permissions) instead of pasting a key. The hub keeps the
-- refresh token only, encrypted and bound to its project; access tokens live for an hour, in memory, during a scan.
alter table projects add column stripe_refresh_encrypted text;
alter table projects add column stripe_account text;
alter table projects add column stripe_livemode boolean;
alter table projects add column stripe_connected_at timestamptz;

-- One row per "Connect Stripe" click: the random state sent to Stripe (stored hashed), single use, 10 minutes.
create table stripe_oauth_states (
  state_hash text primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  expires_at timestamptz not null
);
alter table stripe_oauth_states enable row level security;
create policy tenant on stripe_oauth_states using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert, delete on stripe_oauth_states to hub_app;
