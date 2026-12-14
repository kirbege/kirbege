-- Root causes and recovered revenue.
alter table discrepancies add column cause text check (length(cause) <= 120);
alter table discrepancies add column group_id text check (group_id ~ '^grp_[0-9a-f]{16}$');
-- How a resolved finding was settled, and the money it brought back (minor units).
alter table discrepancies add column resolution text check (resolution in ('invoiced', 'credited', 'usage_corrected', 'written_off', 'not_an_issue'));
alter table discrepancies add column recovered_minor bigint check (recovered_minor >= 0);
create index discrepancies_group on discrepancies (project_id, group_id);
