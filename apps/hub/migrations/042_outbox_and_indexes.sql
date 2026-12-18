-- Alerts waiting to be delivered (notify.ts). An alert is written here in the transaction that decides who gets it,
-- sent at once, and deleted when the mail provider or Slack has taken it. One that fails stays and is tried again by
-- the scheduled job, with growing gaps, for a day; then it is dropped. Before this an alert that failed once (a mail
-- provider's bad minute, a hub restarted between storing a report and sending its alerts) was only a line in the log.
--
-- One row per alert and recipient: a member (the address is read from users when it is sent, so someone removed in
-- the meantime gets nothing) or a Slack channel (its webhook stays encrypted on the channel). The notice is the
-- alert's own text: it names customers and amounts, as the alert does, and lives here at most a day.
create table notification_outbox (
  id uuid primary key,
  org_id uuid not null references organizations(id) on delete cascade,
  kind text not null check (kind in ('email', 'slack')),
  user_id uuid references users(id) on delete cascade,
  channel_id uuid references notification_channels(id) on delete cascade,
  notice jsonb not null,
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null,
  -- Held by the process that is sending it now: nobody else sends it before this passes.
  locked_until timestamptz,
  last_error text check (last_error is null or length(last_error) <= 300),
  created_at timestamptz not null,
  expires_at timestamptz not null,
  check ((kind = 'email' and user_id is not null and channel_id is null) or (kind = 'slack' and channel_id is not null and user_id is null))
);
create index notification_outbox_due on notification_outbox (next_attempt_at);
create index notification_outbox_org on notification_outbox (org_id);
create index notification_outbox_user on notification_outbox (user_id) where user_id is not null;
create index notification_outbox_channel on notification_outbox (channel_id) where channel_id is not null;

alter table notification_outbox enable row level security;
create policy tenant on notification_outbox using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert, update, delete on notification_outbox to hub_app;

-- Indexes for what every page and every night's purge looks up, and had to read whole tables for.
-- A person's organizations: read on every signed-in request, and when an account is deleted. The primary key
-- (org_id, user_id) starts with the organization, so it does not serve a lookup by person.
create index memberships_user on memberships (user_id);
-- An organization's uploads in the last 30 days (counted on every upload, for the plan's limit), and the rows the
-- retention purge deletes, organization by organization.
create index runs_org_uploaded on runs (org_id, uploaded_at);
create index discrepancies_org_seen on discrepancies (org_id, last_seen_at);
create index run_failures_org_reported on run_failures (org_id, reported_at);
create index usage_anomalies_org_detected on usage_anomalies (org_id, detected_at);
create index drill_runs_org_uploaded on drill_runs (org_id, uploaded_at);

-- Deleting an account clears the person from what they decided, were assigned or wrote (the foreign keys set null).
-- Postgres finds those rows by the person: without an index, four reads of the whole findings table per deletion.
-- Partial, since most findings name nobody: the indexes hold only the rows that do.
create index discrepancies_status_by on discrepancies (status_by) where status_by is not null;
create index discrepancies_assignee_user on discrepancies (assignee_id) where assignee_id is not null;
create index discrepancies_pending_by on discrepancies (pending_by) where pending_by is not null;
create index discrepancies_approved_by on discrepancies (approved_by) where approved_by is not null;
create index finding_comments_user on finding_comments (user_id) where user_id is not null;
