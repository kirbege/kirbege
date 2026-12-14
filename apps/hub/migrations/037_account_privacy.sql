-- Account deletion and privacy (docs/security/ACCOUNT_DELETION_MATRIX.md).
--
-- One owner per organization, now in the database too: ownership moves by transfer (orgs.ts, transferOwnership),
-- which demotes and promotes in one transaction, and account deletion is refused for an organization's owner.
create unique index memberships_one_owner on memberships (org_id) where role = 'owner';

-- A comment's text can be removed without removing the comment: by an admin, for personal information included by
-- mistake, or by its author when they delete their account. The row stays, so the finding's history still shows
-- that someone commented and when; redacted_at says the text was taken out, redacted_by by whom (cleared if that
-- person's account is deleted in turn).
alter table finding_comments add column redacted_at timestamptz;
alter table finding_comments add column redacted_by uuid references users(id) on delete set null;
grant update (body, redacted_at, redacted_by) on finding_comments to hub_app;
