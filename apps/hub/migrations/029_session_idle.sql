-- Sessions end after a week without use, as well as 30 days after sign-in (security review, December 2026).
-- last_seen_at is written at most once an hour per session. Sessions open now count as seen at this moment.
alter table sessions add column last_seen_at timestamptz not null default now();
create index sessions_user on sessions (user_id);
