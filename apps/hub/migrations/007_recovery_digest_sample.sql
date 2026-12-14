-- How to recover each finding (and by when), customer names, the weekly digest, and sample data.
alter table discrepancies add column customer_name text check (length(customer_name) <= 200);
alter table discrepancies add column recovery_action text;
alter table discrepancies add column recovery_text text check (length(recovery_text) <= 1000);
alter table discrepancies add column recovery_deadline timestamptz;
alter table memberships add column digest boolean not null default true;
alter table organizations add column last_digest_at timestamptz;
-- Runs loaded from the built-in sample, so they can be removed in one click.
alter table runs add column sample boolean not null default false;
