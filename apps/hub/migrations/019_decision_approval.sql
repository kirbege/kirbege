-- Second approval of decisions on findings. When the organization requires a second approval, a decision that takes
-- money out of the open total (recovered, accepted risk / written off, false positive) on a finding with an amount is
-- first proposed, then applied only when a different member approves it. Until then the finding keeps its status, so
-- the numbers, the close page and the CLI's --previous all still count it as open.
--
-- pending holds the proposed change in the stored vocabulary: {status, resolution, note, recovered_minor (a decimal
-- string or null for the finding's own amount), reference, impact_minor (the amount when proposed, so an approval on
-- a changed amount is refused)}.
alter table discrepancies add column pending jsonb;
alter table discrepancies add column pending_by uuid references users(id) on delete set null;
alter table discrepancies add column pending_at timestamptz;
-- Who approved the decision now in force; cleared by any later change.
alter table discrepancies add column approved_by uuid references users(id) on delete set null;
alter table discrepancies add column approved_at timestamptz;
create index discrepancies_pending on discrepancies (project_id) where pending is not null;
