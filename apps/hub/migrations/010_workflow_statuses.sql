-- The finding workflow: New, Acknowledged, Investigating, Correction prepared, Recovered, Accepted risk, False positive.
-- Stored as before (status + resolution), so reports, the CLI's --previous and older API clients keep working;
-- two active states are added. The workflow name is derived (queries.ts workflowOf):
--   open → New · acknowledged · investigating · correction_prepared
--   resolved + invoiced / usage_corrected / credited → Recovered
--   resolved + written_off, and ignored → Accepted risk · resolved + not_an_issue → False positive
alter table discrepancies drop constraint if exists discrepancies_status_check;
alter table discrepancies add constraint discrepancies_status_check
  check (status in ('open', 'acknowledged', 'investigating', 'correction_prepared', 'resolved', 'ignored'));
