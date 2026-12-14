-- Indexes found missing in the 2026-12-05 review.
-- Every audit write reads the organization's latest entry (order by id desc limit 1), and the chain check pages
-- through an organization's entries by id: both walked the whole table's id index without this.
create index audit_log_org_id on audit_log (org_id, id);
-- A finding's history (its page) reads run_findings by finding; the primary key starts with the run.
create index run_findings_by_finding on run_findings (project_id, discrepancy_id);
-- The close page, pending counts and each upload's "no longer detected" update select a project's findings by period.
create index discrepancies_period on discrepancies (project_id, period_start, period_end);
