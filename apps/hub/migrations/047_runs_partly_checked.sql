-- How many customers a run could not read or price in full. Their findings stay open when the run does not repeat them
-- (it did not look again), and Home does not call billing accounted for while the newest reconciliation left some unread.
alter table runs add column partly_checked integer not null default 0;
