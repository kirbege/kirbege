-- Deleting a person (Account → Delete your account, routes/account.ts): every reference to a user either goes with
-- them (their sessions, passkeys, identities) or is cleared (who set a status, reviewed an anomaly). One reference
-- was left without a rule, so a person who had reviewed an anomaly could not be deleted at all.
alter table usage_anomalies drop constraint if exists usage_anomalies_reviewed_by_fkey;
alter table usage_anomalies add constraint usage_anomalies_reviewed_by_fkey foreign key (reviewed_by) references users(id) on delete set null;
