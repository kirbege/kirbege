-- Unusual usage: judged against the median of up to six earlier periods (not one), reviewed by a person with a
-- reason, and with thresholds each project can set (defaults: below half, or more than three times, the baseline).
alter table usage_anomalies add column baseline_periods integer not null default 1;
alter table usage_anomalies add column review text check (review in ('problem', 'expected'));
alter table usage_anomalies add column review_note text;
alter table usage_anomalies add column reviewed_by uuid references users(id);
alter table usage_anomalies add column reviewed_at timestamptz;
alter table projects add column anomaly_drop_below numeric not null default 0.5 check (anomaly_drop_below > 0 and anomaly_drop_below < 1);
alter table projects add column anomaly_spike_above numeric not null default 3 check (anomaly_spike_above > 1 and anomaly_spike_above <= 100);
-- Only the review can change; what was detected stays as it was inserted.
grant update (review, review_note, reviewed_by, reviewed_at) on usage_anomalies to hub_app;
