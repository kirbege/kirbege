-- The hub's scheduled jobs (missed-run alerts, hosted scans, the weekly digest, the retention purge) are claimed
-- here, so any number of hub processes can run and each job still runs once per period, and a restart neither
-- loses a due run nor repeats one that just finished. A claim sets next_run_at a period ahead and holds a lease;
-- a process that dies mid-job leaves the lease to expire, and the next tick after that runs the job again.
-- Read and written only by the hub's own system role, never under a tenant.
create table scheduled_jobs (
  name text primary key,
  next_run_at timestamptz not null,
  locked_until timestamptz,
  last_started_at timestamptz,
  last_finished_at timestamptz,
  last_error text
);
