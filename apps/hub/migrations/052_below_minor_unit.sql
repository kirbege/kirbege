-- A finding worth less than the smallest unit of its currency on its own (a tenth of a cent an event): its amount is 0, and
-- money is owed all the same. The customer's findings together carry it (core impact.belowMinorUnit).
alter table discrepancies add column below_minor_unit boolean not null default false;
-- And in each reconciliation that found it, which its history shows.
alter table run_findings add column below_minor_unit boolean not null default false;
