-- While a scan exchanges the project's Stripe refresh token (Stripe replaces it on every exchange), it holds this lease
-- instead of a row lock: the exchange is an HTTP call and must not hold a database transaction open. A lease still set
-- after it expires means an exchange was interrupted (the process stopped before storing the new token), so a refused
-- refresh token afterwards is reported as that, not as the customer revoking access.
alter table projects add column stripe_refresh_lease_until timestamptz;
