-- Alert rules. Each Slack channel and each member's email can ask for only the alerts that matter to them: a
-- minimum amount (in the project's currency, major units) and a minimum confidence. Operational alerts (failed and
-- missed runs, unusual usage) always go out: they are about the monitoring itself, not about money.
alter table notification_channels add column min_amount numeric(20, 6) not null default 0 check (min_amount >= 0);
alter table notification_channels add column min_confidence text not null default 'investigate'
  check (min_confidence in ('confirmed', 'potential', 'investigate'));
alter table memberships add column alert_min_amount numeric(20, 6) not null default 0 check (alert_min_amount >= 0);
alter table memberships add column alert_min_confidence text not null default 'investigate'
  check (alert_min_confidence in ('confirmed', 'potential', 'investigate'));

-- A drop in usage that reached the provider while the app's own records held steady: the integration broke.
alter table usage_anomalies drop constraint if exists usage_anomalies_kind_check;
alter table usage_anomalies add constraint usage_anomalies_kind_check
  check (kind in ('stopped', 'dropped', 'spiked', 'submitted_stopped', 'submitted_dropped'));
