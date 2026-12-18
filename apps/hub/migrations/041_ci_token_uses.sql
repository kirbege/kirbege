-- CI ID tokens already exchanged (routes/ci.ts): an ID token is good for one exchange, so a token copied from a job's
-- log or environment cannot be exchanged again for as long as it is valid. Holds a SHA-256 of the issuer and the
-- token's jti, and when the token expires: no repository, organization, person or token in the clear. Read and written
-- only by the hub's own system role, never under a tenant; purged daily once expired (purgeExpired).
create table ci_token_uses (
  jti_hash text primary key check (jti_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null
);
create index ci_token_uses_expires on ci_token_uses (expires_at);
