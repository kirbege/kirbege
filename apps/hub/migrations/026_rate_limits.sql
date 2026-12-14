-- Sign-in rate limits kept in the database, so they hold across several hub processes and survive a
-- restart. Keys are SHA-256 hashes of "email:<address>" or "ip:<address>": no address is stored in the clear.
-- Read and written only by the hub's own system role, never under a tenant.
create table rate_limit_hits (
  key_hash text not null check (key_hash ~ '^[0-9a-f]{64}$'),
  at timestamptz not null
);
create index rate_limit_hits_key on rate_limit_hits (key_hash, at);
