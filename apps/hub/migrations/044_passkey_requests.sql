-- A member's request that an organization approve their passkey (passkey_approvals, migration 038).
--
-- Adding someone to an organization needs only their email address, not their agreement. Before this migration the
-- organization's admins were shown every member's unapproved passkeys, so adding a stranger's address showed the name
-- and date of each passkey that person had (AI security review, 2026-12-15). Now a passkey is shown to an
-- organization's admins only after the person, having used it there, asked for it to be approved.

create table passkey_requests (
  org_id uuid not null,
  user_id uuid not null,
  passkey_id uuid not null references passkeys(id) on delete cascade,
  requested_at timestamptz not null default now(),
  primary key (org_id, passkey_id),
  -- It goes with the membership: someone removed and added again has asked for nothing.
  foreign key (org_id, user_id) references memberships(org_id, user_id) on delete cascade
);
create index passkey_requests_passkey on passkey_requests (passkey_id);
create index passkey_requests_member on passkey_requests (org_id, user_id);
alter table passkey_requests enable row level security;
create policy tenant on passkey_requests using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert, delete on passkey_requests to hub_app;
