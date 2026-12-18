-- Of what a finding was worth when somebody settled it (settled_minor), the part that was counted here and not in another
-- finding about the same invoice lines. Null: not settled, or settled by the materiality rule or an uploaded report. It
-- was worked out again from what the findings are worth now, so a decision changed when a later report found less, and
-- money billed already was open again (2026-12-17, found by made-up-decisions.test.ts).
alter table discrepancies add column settled_here_minor bigint;
