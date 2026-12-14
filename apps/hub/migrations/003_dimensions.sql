-- Dimensional pricing: the dimension value a finding belongs to ("model=gpt-x"), shown next to the customer.
alter table discrepancies add column dimension text check (length(dimension) <= 200);
