-- When each run's period's invoice closes, what could still be fixed before it, and how fast events reached the
-- provider, as the report says (core close.ts).
alter table runs add column close jsonb;
