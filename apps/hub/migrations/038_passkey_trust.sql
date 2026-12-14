-- Which passkeys count for an organization's "passkey" rule (and an owner's passkey under "single sign-on only").
--
-- Adding a passkey needs only an email confirmation, so before this migration anyone holding a member's mailbox could
-- add a passkey of their own, use it, and meet the rule (review, 2026-12-10). Now a passkey counts for an organization
-- only once that organization approved it (passkey_approvals): by an admin while the organization requires passkeys or
-- single sign-on; with the rule, for the passkey the admin turning it on just used; by the organization whose single
-- sign-on opened the session it was added in; or inherited from an approved passkey used just before adding it.

-- The passkey this session last used (passkey_at says when). Removing the passkey stops it counting.
alter table sessions add column passkey_id uuid references passkeys(id) on delete set null;

-- Who approved is in the organization's audit log (organization.passkey_approved), not here.
create table passkey_approvals (
  org_id uuid not null references organizations(id) on delete cascade,
  passkey_id uuid not null references passkeys(id) on delete cascade,
  approved_at timestamptz not null default now(),
  primary key (org_id, passkey_id)
);
create index passkey_approvals_passkey on passkey_approvals (passkey_id);
alter table passkey_approvals enable row level security;
create policy tenant on passkey_approvals using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert on passkey_approvals to hub_app;
