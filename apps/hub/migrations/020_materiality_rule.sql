-- Accept small findings as risk by rule, per project, off by default. When on, after each upload (and when the rule is
-- turned on) open, confirmed findings below the project's materiality threshold are marked Accepted risk (written
-- off), unless their cause adds up to the threshold or more across its open findings: many small findings from one
-- cause are material together and stay open. With the organization's second approval on, the rule only proposes,
-- and a member approves. A finding accepted by the rule is reopened when a later run puts it at or above the
-- threshold. Nothing is sent to a billing provider, and every change is in the audit log.
alter table projects add column auto_accept_small boolean not null default false;
alter table discrepancies add column accepted_by_rule boolean not null default false;
