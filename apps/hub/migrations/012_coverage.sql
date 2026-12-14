-- Chain coverage: which links of the billing chain each run checked (core coverage.ts), as the CLI computed it.
-- Older runs have none and show no coverage.
alter table runs add column coverage jsonb;
