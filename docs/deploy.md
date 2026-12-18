# Deploying the hub

Two ways to run it. Both use the same container image (`apps/hub/Dockerfile`).

- **On your machine:** Docker or Podman runs the hub and a Postgres next to it (`compose.yaml`). Use it to try the
  hub, for demos, or for a self-hosted install.
- **Hosted:** Render runs the hub (`render.yaml`), and Neon holds the database. This is the
  service customers sign in to.

The hub is a Node process (22 or later; the image runs 24) and one Postgres database. There is no separate queue,
cache or worker. The scheduled jobs (missed-run alerts, alert retries, the weekly digest, the retention purge, hosted
scans) run inside the hub, each on its own timer so a slow one does not hold the others, and each run is
claimed in the database (`scheduled_jobs`), so you can run more than one instance: each job still runs once per
period, and a restart neither skips a due run nor repeats one that just finished. A claim is a lease with a token only
its holder knows: a running job renews it, another instance takes the job over only when the lease has run out (the
instance died or stalled), and an instance that lost its lease can no longer release or change the new holder's. To keep the jobs off some
instances (web-only), set `HUB_SCHEDULER=0` on them. Migrations run when it starts. If two copies start at once
(a deploy starts the new one before stopping the old), the second waits and skips migrations that are already done.

---

## 1. On your machine (Docker or Podman)

```bash
cp .env.example .env              # optional; every value has a local default
docker compose up -d --build      # Podman: podman compose up -d --build   (or podman-compose up -d --build)
curl localhost:8787/healthz       # ok
```

Open http://localhost:8787 and sign in with any email address. Without `RESEND_API_KEY`, the sign-in link is
printed in the hub's log:

```bash
docker compose logs hub | grep -o 'http://localhost:8787/auth/verify?token=[^ "\\]*'
```

Create an organization, a project, and an API token (Settings → API access). Then send it a report from this
repository. `npx kirbege` works once the CLI is published to npm; until then, use the build in this checkout:

```bash
npm ci && npm run build
KIRBEGE_HUB_URL=http://localhost:8787 KIRBEGE_HUB_TOKEN=kbk_... \
  node packages/cli/dist/bin.js assure -c examples/revenue-assurance/kirbege.yml --upload
```

| Task | Command |
|---|---|
| Logs | `docker compose logs -f hub` |
| Upgrade after `git pull` | `docker compose up -d --build` (migrations run at start) |
| Stop, keeping the data | `docker compose down` |
| Delete everything, data included | `docker compose down -v` |
| Back up (encrypted, verified on restore) | `scripts/backup/backup.sh`: see `docs/security/BACKUP_AND_RECOVERY.md` |
| Restore into a new database, and check it | `scripts/backup/restore.sh`: same document |
| psql | `docker compose exec db psql -U kirbege` |

Notes:
- With Podman, `podman compose` hands the file to whichever compose program is installed (docker-compose or
  podman-compose). Both work. Podman builds OCI images, which leave out the Dockerfile's `HEALTHCHECK`. The
  health check in `compose.yaml` covers it.
- Port 8787 taken? Set both `HUB_PORT=8788` and `HUB_BASE_URL=http://localhost:8788` in `.env`. The hub accepts
  forms only from `HUB_BASE_URL`, so signing in fails with "This form was sent from another site" if they differ.
- The hub is published on `127.0.0.1` only (`HUB_PUBLISH_ADDRESS`, default `127.0.0.1`): other machines on your
  network cannot reach it. The database is not published on a host port at all. Only the hub reaches it.
- To make it reachable from other machines, see "Remote access" below. Publishing on another address without it
  makes the hub refuse to start.
- For a quick look without Postgres: `docker run --rm -p 127.0.0.1:8787:8787 -e HUB_PUBLISH_ADDRESS=127.0.0.1
  kirbege-hub` uses the embedded database in `/data` (lost when the container goes, unless you mount a volume there).
  The container cannot see where its port is published, so it starts only when `HUB_PUBLISH_ADDRESS` says (or with
  `HUB_REMOTE_ACCESS=1`). Keep the `127.0.0.1:` too: a bare `-p 8787:8787` publishes on every interface.
- Run natively (`npm run hub`), the hub listens on `127.0.0.1` (`HUB_HOST`).

### Remote access

A hub that other machines reach (a server, a reverse proxy on the same machine, a tunnel for a demo) is a different
mode, and the hub must be told so. It refuses to start when its `HUB_BASE_URL` is not on this machine, when
`HUB_HOST` is not a loopback address, or when compose publishes it beyond `127.0.0.1`, unless `HUB_REMOTE_ACCESS=1`.
With `HUB_REMOTE_ACCESS=1`:

- `HUB_BASE_URL` must be `https://`. The hub does not terminate TLS itself: put a TLS-terminating reverse proxy in
  front (Caddy, nginx, a load balancer, Render, a Cloudflare Tunnel) and let only it reach the hub's port. An https
  address also makes the hub require `DATABASE_URL`, `RESEND_API_KEY`, `HUB_EMAIL_FROM` and `HUB_ENCRYPTION_KEY`,
  so sign-in links go by email, never to a log. (`HUB_DEV_EMAIL_TO_LOG=1` is still allowed outside
  `NODE_ENV=production`, for a private demo through a tunnel: only whoever reads the hub's output can then sign in.)
- Set `HUB_TRUST_PROXY=1` when exactly one proxy appends `X-Forwarded-For` (rate limits use the client address).
- The hub logs a warning at start saying it is reachable from other machines.
- Every page needs a session and every API call a token, whatever the mode: remote access changes who can reach the
  hub, never what it lets them do without signing in.

| Setup | Settings |
|---|---|
| Docker on a server, TLS proxy on the same host | `HUB_REMOTE_ACCESS=1`, `HUB_BASE_URL=https://hub.example.com`, keep `HUB_PUBLISH_ADDRESS=127.0.0.1`; the proxy forwards to `127.0.0.1:8787` |
| Docker, proxy on another host | as above, and `HUB_PUBLISH_ADDRESS` set to the private address the proxy reaches; firewall the port to the proxy |
| Native, proxy on the same host | `HUB_REMOTE_ACCESS=1`, `HUB_BASE_URL=https://…`; `HUB_HOST` stays `127.0.0.1` |
| Render | `render.yaml` sets `HUB_REMOTE_ACCESS=1`; Render terminates TLS |

A local hub (no `HUB_REMOTE_ACCESS`) also refuses requests whose `Host` is not its own address or a loopback name,
so a web page on another site cannot reach it by pointing its domain at `127.0.0.1` (DNS rebinding).

---

## 2. Hosted: Render + Neon

About an hour. You need: the repository on GitLab (or GitHub), a domain, and accounts at Render, Neon and
Resend. Turn on MFA on each (roadmap L9).

### 2.1 Neon (database)

1. Create a project, Postgres 17, in **AWS US East (N. Virginia)**, next to Render's `virginia` region set in
   `render.yaml`. If you choose another region, change `region:` in `render.yaml` to match.
2. Copy the **direct** connection string (the host without `-pooler`), ending in `?sslmode=require`. This is
   `DATABASE_URL`. The owner role Neon creates can create the `hub_app` role that tenant isolation uses, so no
   extra database setup is needed.
3. Neon's free plan suspends an idle database and counts compute hours. The hub queries it every minute (the
   scheduler claims its jobs, and retries alerts that did not go out), so the database is never idle. Check compute
   use after the first week, and move to a paid plan if it nears the free allowance.
4. Backups: Neon keeps a short point-in-time restore window (its length depends on the plan: check it in Neon's
   settings, and record it in `docs/security/BACKUP_AND_RECOVERY.md`). Also take your own encrypted copies with
   `scripts/backup/backup.sh` and restore one into a scratch database on a schedule: same document.

### 2.2 Resend (email)

1. Add the sending domain (for example `mail.<your domain>`) and add the DNS records Resend shows (SPF and DKIM).
   Wait for it to say Verified.
2. Create an API key with **Sending access** for that domain only. This is `RESEND_API_KEY`.
3. `HUB_EMAIL_FROM` is for example `Kirbege <hub@mail.<your domain>>`.

### 2.3 The encryption key

```bash
openssl rand -base64 32
```

This is `HUB_ENCRYPTION_KEY`. Save it in your password manager before you paste it into Render. It encrypts stored
Slack webhooks and Stripe tokens. Without it they cannot be read, and they are not in the database backups in any
usable form. To rotate it later, see "Key rotation" in `apps/hub/README.md`.

### 2.4 Render

1. Connect your GitLab account (Account settings → Git providers).
2. **New → Blueprint**, pick this repository. Render reads `render.yaml` and proposes one service:
   `kirbege-hub` (Docker, Starter). The website is on Cloudflare Pages (`apps/website/README.md`).
3. Fill in the values it asks for:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | Neon's direct connection string |
   | `HUB_BASE_URL` | For now `https://kirbege-hub.onrender.com` (the address Render gives the service) |
   | `RESEND_API_KEY`, `HUB_EMAIL_FROM` | From 2.2 |
   | `HUB_ENCRYPTION_KEY` | From 2.3 |

4. Apply. The first hub deploy builds the image (a few minutes), runs the migrations, and goes live when
   `/healthz` answers.
5. Check: open `https://kirbege-hub.onrender.com/healthz` (it should say `ok`), then sign in with your email.
   The link should arrive by email, not appear in the log.

`HUB_BASE_URL` must be the exact address people use. Sign-in links, cookies and the check that a form was sent from
this site all depend on it.

### 2.5 Your domain

1. In the hub's Render service: Settings → Custom domains. Add `hub.<your domain>`.
2. At your DNS provider, add the CNAME Render shows (to `kirbege-hub.onrender.com`). Render issues the TLS
   certificate itself.
3. Change `HUB_BASE_URL` to `https://hub.<your domain>`. Render redeploys.
4. The website (`<your domain>`, `www`) is a Cloudflare Pages custom domain, and getting it into search results has
   its own steps: "Go live in search" in `apps/website/README.md`.

### 2.6 Client addresses (check once)

Sign-in links are limited to 30 per client address every 15 minutes, and to 5 per email address every 15 minutes
and 20 a day. With `HUB_TRUST_PROXY=1` (set in `render.yaml`) the client address is the last entry in
`X-Forwarded-For`. That is right when Render's proxy appends the address it received the request from. **This has
not been checked on Render.** If the last entry is an address of Render's own, all users share a few addresses and a
busy quarter of an hour could hit the limit. To check once after the first deploy: ask for 30 sign-in links in 15
minutes from one network (a loop with curl), each for a different email address you can read (`you+1@…`,
`you+2@…`), so the per-address limit is not what stops them. Then ask for one more, for yet another address, from
another network (phone data). The page answers the same whether a link was sent or not, so look for the email: the
last one should arrive. If it does not, the hub needs to read the address from another header; until then, removing
`HUB_TRUST_PROXY` does not help, since the connection then comes from Render's proxy too.

### 2.7 Day to day

| Task | How |
|---|---|
| Deploy | Push to the default branch. The hub redeploys only when the hub or its packages change |
| Logs | Render → kirbege-hub → Logs (JSON lines, with no emails, report contents or secrets) |
| Roll back | Render → Events → Rollback. Migrations only go forward: a rollback runs older code on the newer schema. Before rolling back past a deploy that added a migration, read that migration: added tables and columns are harmless to older code, changed constraints may not be |
| Shell (key rotation) | Render → Shell: `node apps/hub/dist/rotate-keys.js` (`docs/security/KEY_MANAGEMENT.md`) |
| Backups and restore checks | `docs/security/BACKUP_AND_RECOVERY.md` |
| Uptime alert | Point an uptime checker (Better Stack, UptimeRobot, free tiers) at `https://hub.<your domain>/healthz` |

### 2.8 What it costs

Render Starter for the hub, plus Neon's free plan, plus Resend's free plan (100 emails a day). That is about $7 a
month. The website is free on Cloudflare Pages. These were Render's, Neon's and Resend's listed prices when written; check
them when you sign up.

### Moving off Render or Neon later

Nothing is tied to either. The hub needs a Postgres connection string and the environment variables above. To
move: `pg_dump -Fc` from Neon, `pg_restore --no-owner` into the new database, run the same image anywhere that runs
containers (Cloud Run with at least one instance, ECS, Fly, a VM with `compose.yaml`), and change `DATABASE_URL` and
DNS.
