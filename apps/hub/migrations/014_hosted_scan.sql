-- Hosted Stripe scan (opt-in: HUB_HOSTED_SCAN=1 on the server, then an admin saves a key per project). The key is a
-- restricted Stripe key with read access only, encrypted (AES-256-GCM, key outside the database); only a hint
-- (its prefix and last 4 characters) is ever shown.
alter table projects add column stripe_key_encrypted text;
alter table projects add column stripe_key_hint text;
alter table projects add column scan_every_hours int check (scan_every_hours is null or scan_every_hours between 1 and 168);
alter table projects add column last_scan_at timestamptz;
alter table projects add column last_scan_error text;
