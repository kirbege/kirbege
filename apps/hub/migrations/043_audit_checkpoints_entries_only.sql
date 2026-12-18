-- Audit chain checkpoints no longer count entries "from before the chain started": every entry is written with its
-- hash, and one without now breaks the chain (orgs.ts, verifyAuditChain). The count was always 0 for a hub created
-- after migration 018.
alter table audit_checkpoints drop column unchained;
