-- When the session last used a passkey: a passkey sign-in, or "Use my passkey" to confirm. An organization's
-- "passkey" rule (and an owner's passkey under "single sign-on only") reads this, not the session's method: adding a
-- passkey needs only an email confirmation, so it must not count as using one (review, 2026-12-06), and a session
-- signed in by one organization's single sign-on can still meet another organization's passkey rule.
-- Not backfilled: a session that only added a passkey cannot be told apart, so each uses its passkey once more.
alter table sessions add column passkey_at timestamptz;
