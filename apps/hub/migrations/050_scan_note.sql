-- What a hosted scan that worked did not read (it stopped at its invoice limit), apart from why one failed: kept in
-- last_scan_error, the project read as one whose data had stopped arriving.
alter table projects add column last_scan_note text;
