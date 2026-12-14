-- Who holds a scheduled job's lease. A claim writes a fresh token; only the worker holding that token may renew or
-- release the lease, or record how the run ended. Before this, a job was released by name alone: a worker that had
-- outlived its lease released the lease of the worker that had taken the job over, and a third could start beside it.
alter table scheduled_jobs add column claim_token uuid;
