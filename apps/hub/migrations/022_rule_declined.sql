-- The materiality rule (migration 020) leaves a finding alone once a person has overruled it: changed the status of a
-- finding the rule accepted, or rejected a proposal the rule made. Without this, the next upload would accept or
-- propose it again and undo the person's decision.
alter table discrepancies add column rule_declined boolean not null default false;
