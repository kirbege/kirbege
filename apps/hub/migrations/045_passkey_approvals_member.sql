-- An organization's approval of a passkey (migration 038) ends with the membership it was given to.
--
-- The approval named the organization and the passkey only, so it outlived the member: someone removed, by an admin or
-- by the directory, and added again later met the organization's passkey rule at once, with a passkey nobody had looked
-- at since (AI security review, 2026-12-15). Like a request (migration 044), it now belongs to the membership.

alter table passkey_approvals add column user_id uuid;
update passkey_approvals a set user_id = p.user_id from passkeys p where p.id = a.passkey_id;
-- Approvals of people who have left: what this migration is for.
delete from passkey_approvals a where not exists (select 1 from memberships m where m.org_id = a.org_id and m.user_id = a.user_id);
alter table passkey_approvals alter column user_id set not null;
alter table passkey_approvals add foreign key (org_id, user_id) references memberships(org_id, user_id) on delete cascade;
create index passkey_approvals_member on passkey_approvals (org_id, user_id);
