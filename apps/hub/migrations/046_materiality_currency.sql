-- The materiality threshold (migration 017) is an amount of money, and kept no currency: a project with findings in two
-- compared both with one number, and the rule (migration 020) could accept 900 yen against a threshold of 10.00 dollars.
-- It now says which currency it is in, and folds and accepts findings in that one only. Null until a threshold is set
-- and the project has had a run.
alter table projects add column materiality_currency text;
