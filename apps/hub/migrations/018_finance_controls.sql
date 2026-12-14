-- Finance controls: a tamper-evident audit log, an auditor role, and a second person to approve period sign-offs.
--
-- Audit log: each new entry carries the SHA-256 of its own contents and of the entry before it in the same
-- organization (a hash chain), computed by the hub when it writes the entry. The application role could already
-- only insert and read audit entries, never change or delete them; the chain also makes a change made directly in
-- the database visible, unless every later hash is recomputed too, which the latest hash recorded elsewhere (it is in
-- every export) detects. Entries written before this migration have no hash and are reported as before the chain.
alter table audit_log add column prev_hash text check (prev_hash is null or prev_hash ~ '^[0-9a-f]{64}$');
alter table audit_log add column hash text check (hash is null or hash ~ '^[0-9a-f]{64}$');

-- Auditor: reads everything a viewer reads, plus the full audit log and its verification; changes nothing. Access can
-- end on a date, after which the membership no longer signs in to the organization.
alter table memberships drop constraint memberships_role_check;
alter table memberships add constraint memberships_role_check check (role in ('owner', 'admin', 'member', 'viewer', 'auditor'));
alter table memberships add column access_until timestamptz;

-- Second approval: when on, a sign-off is first prepared, then approved by a different member, on the same numbers.
alter table organizations add column require_second_approval boolean not null default false;
alter table period_signoffs add column kind text not null default 'signed' check (kind in ('signed', 'prepared', 'approved'));
alter table period_signoffs add column approves uuid references period_signoffs(id) on delete cascade;
