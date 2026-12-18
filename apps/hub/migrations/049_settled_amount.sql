-- What a finding was worth when somebody settled it (its impact then, with its sign). Null: not settled, or settled by the
-- materiality rule, which looks at the amount again on every upload. A finding worth more since is kept at this amount and
-- the rest is a finding of its own, open (packages/core/src/settled.ts): it used to stay settled, whole, and what came
-- after the decision was in no open total.
alter table discrepancies add column settled_minor bigint;
