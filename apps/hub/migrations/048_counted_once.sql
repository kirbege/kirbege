-- A Stripe scan and a reconciliation of the same month can both find the units one invoice line lacks. Each is its own
-- finding, with its own evidence, and the money was in every total twice. It is now counted once, worked out again on
-- every upload and decision (src/counted-once.ts):
--   counted_in       the finding that carries this one's amount. Null: this one's amount is counted here.
--   part_counted_in  another finding about the same invoice lines that carries part of this one's amount (it was decided
--                    there, or is confirmed there), and elsewhere_minor how much, with the sign of impact_minor.
--   amount_minor     what is left to count here: what every total adds up. With part_counted_in gone, all of it.
--   count_start/end  for a scan's finding a reconciliation also has: that reconciliation's period, which the close and
--                    the trend count it in. An invoice line can cover another time than the billing period (a customer
--                    who joined on the 10th), and the money was then in no period's close.
--   conflicts_with   a finding of the other kind about the same line that says the opposite (not billed against billed
--                    too much). Both stay counted, and neither is proposed for billing until one is decided.
-- from_scan is what kind of report a finding is from. A report says nothing about the findings of the other kind.
alter table discrepancies add column from_scan boolean not null default false;
alter table discrepancies add column counted_in text;
alter table discrepancies add column part_counted_in text;
alter table discrepancies add column elsewhere_minor bigint not null default 0;
alter table discrepancies add column conflicts_with text;
alter table discrepancies add column count_start timestamptz;
alter table discrepancies add column count_end timestamptz;
alter table discrepancies add column amount_minor bigint
  generated always as (impact_minor - case when part_counted_in is null then 0 else elsewhere_minor end) stored;
alter table discrepancies add constraint discrepancies_counted_in_fkey
  foreign key (project_id, counted_in) references discrepancies (project_id, id) on delete set null (counted_in);
alter table discrepancies add constraint discrepancies_part_counted_in_fkey
  foreign key (project_id, part_counted_in) references discrepancies (project_id, id) on delete set null (part_counted_in);
alter table discrepancies add constraint discrepancies_conflicts_with_fkey
  foreign key (project_id, conflicts_with) references discrepancies (project_id, id) on delete set null (conflicts_with);
create index discrepancies_counted_in on discrepancies (project_id, counted_in) where counted_in is not null;
create index discrepancies_part_counted_in on discrepancies (project_id, part_counted_in) where part_counted_in is not null;
create index discrepancies_conflicts_with on discrepancies (project_id, conflicts_with) where conflicts_with is not null;
create index discrepancies_from_scan on discrepancies (project_id) where from_scan;
