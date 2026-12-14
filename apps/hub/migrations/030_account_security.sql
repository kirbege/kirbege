-- Account security (December 2026): sign in with Google or Microsoft, passkeys, confirming it is you before
-- sensitive actions, single sign-on and directory sync through WorkOS, a list of sessions, new-device emails and
-- sign-ins in the audit log. The new tables are read and written by the hub's system role only (src/auth.ts,
-- src/account.ts), never under a tenant: like sessions, they belong to a person, not to an organization.

-- Each session gets an id to show and end it by (its token stays hashed), how it proved who it is (the strongest
-- way so far: a passkey used later in the session upgrades it), when the person last confirmed it is them (sensitive
-- actions need that within 10 minutes), its device and browser, and for single sign-on, the organization whose
-- identity provider signed it in.
alter table sessions add column id uuid not null default gen_random_uuid();
create unique index sessions_id on sessions (id);
alter table sessions add column method text not null default 'email' check (method in ('email', 'google', 'microsoft', 'passkey', 'sso'));
alter table sessions add column confirmed_at timestamptz not null default now();
alter table sessions add column device_hash text check (device_hash ~ '^[0-9a-f]{64}$');
alter table sessions add column user_agent text check (length(user_agent) <= 200);
alter table sessions add column sso_org_id uuid references organizations(id) on delete set null;

-- A sign-in link sent to confirm an open session (not to start one) names that session, hashed.
alter table login_tokens add column session_hash text check (session_hash ~ '^[0-9a-f]{64}$');

-- Identities from outside: a Google or Microsoft account, or a person at an organization's identity provider
-- (through WorkOS). The subject is the provider's stable id for the person, never the email address.
create table user_identities (
  provider text not null check (provider in ('google', 'microsoft', 'sso')),
  subject text not null check (length(subject) between 1 and 255),
  user_id uuid not null references users(id) on delete cascade,
  email text check (length(email) <= 254),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  primary key (provider, subject)
);
create index user_identities_user on user_identities (user_id);

-- Passkeys (WebAuthn credentials). Only the public key is stored; the private key never leaves the person's device.
create table passkeys (
  id uuid primary key,
  user_id uuid not null references users(id) on delete cascade,
  credential_id text not null unique check (credential_id ~ '^[A-Za-z0-9_-]+$' and length(credential_id) <= 1400),
  public_key bytea not null,
  counter bigint not null default 0,
  transports text[] not null default '{}',
  name text not null check (length(name) between 1 and 60),
  backed_up boolean not null default false,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index passkeys_user on passkeys (user_id);

-- A sign-in in progress: the OAuth state (with its nonce and PKCE verifier) or the WebAuthn challenge. Keyed by a
-- hash of the random value, used once, 10 minutes. The browser that started it holds a cookie naming it.
create table auth_flows (
  key_hash text primary key check (key_hash ~ '^[0-9a-f]{64}$'),
  kind text not null check (kind in ('google', 'microsoft', 'sso', 'passkey')),
  purpose text not null check (purpose in ('signin', 'link', 'register', 'confirm')),
  user_id uuid references users(id) on delete cascade,
  session_hash text,
  org_id uuid references organizations(id) on delete cascade,
  data jsonb not null default '{}',
  next text check (length(next) <= 300),
  expires_at timestamptz not null
);

-- Devices a person has signed in from (a long-lived random cookie, hashed): a sign-in from a new one is emailed.
create table known_devices (
  user_id uuid not null references users(id) on delete cascade,
  device_hash text not null check (device_hash ~ '^[0-9a-f]{64}$'),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  primary key (user_id, device_hash)
);

-- A person's own security history, on the Account page: sign-ins, sign-outs, passkeys, linked identities.
create table security_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references users(id) on delete cascade,
  action text not null,
  detail jsonb not null default '{}',
  at timestamptz not null default now()
);
create index security_events_user on security_events (user_id, at desc);

-- Directory-sync webhooks already handled, by WorkOS event id: a replayed delivery changes nothing.
create table webhook_events (
  id text primary key check (length(id) <= 100),
  received_at timestamptz not null default now()
);

-- Per organization:
--   session_max_hours: members must sign in again this long after signing in (null: the hub's 30 days).
--   sign_in_policy: any (every sign-in method), passkey (a passkey, or this organization's single sign-on), sso
--     (this organization's single sign-on only; owners may also use a passkey, so a broken identity provider
--     cannot lock everyone out).
--   workos_org_id, sso_domains: single sign-on through WorkOS for these email domains (verified in WorkOS).
--   sso_default_role: the role given to people who arrive by single sign-on or directory sync without a membership
--     (null: they are not added; an admin adds them).
alter table organizations add column session_max_hours integer check (session_max_hours between 1 and 720);
alter table organizations add column sign_in_policy text not null default 'any' check (sign_in_policy in ('any', 'passkey', 'sso'));
alter table organizations add column workos_org_id text unique check (workos_org_id ~ '^org_[0-9A-Za-z]{1,60}$');
alter table organizations add column sso_domains text[] not null default '{}';
alter table organizations add column sso_default_role text check (sso_default_role in ('member', 'viewer'));
