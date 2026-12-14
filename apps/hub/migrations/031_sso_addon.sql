-- Single sign-on and directory sync are paid (approved 2026-12-06; src/ee/plans.ts): included in Business and
-- Enterprise, an add-on on Starter and Growth. sso_addon records the add-on. Until billing exists, the operator sets it
-- by hand, as with the plan: update organizations set sso_addon = true where id = '…';
alter table organizations add column sso_addon boolean not null default false;
