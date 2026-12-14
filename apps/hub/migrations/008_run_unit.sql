-- What the meter counts, and what each run compared, as the report says.
alter table runs add column unit text check (length(unit) <= 40);
alter table runs add column compared jsonb not null default '[]';
