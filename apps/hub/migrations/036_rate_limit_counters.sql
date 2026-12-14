-- Request limits for the API, exports, scans and settings (ratelimit.ts, WindowLimiter): one counter per key and
-- fixed window instead of one row per request, so a busy API token costs a row a minute, not one per call. Kept
-- in Postgres so every hub process sees the same counts. Keys are SHA-256 hashes of "<limit>:<subject>", where the
-- subject is a project, organization or user id or a client address: no token, email or address in the clear.
-- Read and written only by the hub's own system role, never under a tenant; purged daily (purgeRateLimits).
create table rate_limit_counters (
  key_hash text not null check (key_hash ~ '^[0-9a-f]{64}$'),
  window_start timestamptz not null,
  hits integer not null check (hits >= 0),
  primary key (key_hash, window_start)
);
create index rate_limit_counters_window on rate_limit_counters (window_start);
