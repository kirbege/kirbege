/** Entry point: reads the configuration (config.ts lists every variable), then starts the hub and its scheduled jobs. */
import { createHubApp } from './app.js';
import { readConfig } from './config.js';
import { runDueScans, scanAlerts } from './hosted-scan.js';
import { createPgliteDb, createPostgresDb, migrate } from './db.js';
import { jsonLogger } from './log.js';
import { listen, localHosts } from './listen.js';
import { ConsoleMailer, ResendMailer } from './mail.js';
import { checkAuditChain, purgeExpired } from './orgs.js';
import { checkStoredSecrets } from './rotate.js';
import { purgeRateLimits } from './ratelimit.js';
import { checkMissedRuns } from './alerts.js';
import { sendWeeklyDigests } from './digest.js';
import { Notifier } from './notify.js';
import { startScheduler, type Job } from './scheduler.js';

const log = jsonLogger();
const config = readConfig(process.env);
if (config.errors.length) {
  for (const e of config.errors) log.error(`refusing to start: ${e}`);
  process.exit(1);
}
for (const w of config.warnings) log.warn(w);
const { baseUrl, encryptionKey, hostedScan, stripeApp, google, microsoft, workos } = config;

const db = config.databaseUrl ? await createPostgresDb(config.databaseUrl, log) : await createPgliteDb(config.dataDir);
const applied = await migrate(db);
if (applied.length) log.info('migrations applied', { names: applied.join(',') });
// Stored credentials the configured keys cannot read: said at startup (counts only), never decrypted into a log.
{
  const s = await checkStoredSecrets(db, encryptionKey);
  if (s.undecryptable) log.error('stored credentials cannot be decrypted with the configured keys: restore the right HUB_ENCRYPTION_KEY (docs/security/KEY_MANAGEMENT.md)', { stored: s.stored, undecryptable: s.undecryptable });
  if (s.underPreviousKey) log.warn('stored credentials are still under a previous key: run npm run rotate-keys -w @kirbege/hub', { underPrevious: s.underPreviousKey });
}
const mailer = config.resend ? new ResendMailer(config.resend.apiKey, config.resend.from) : new ConsoleMailer();
if (stripeApp && hostedScan) log.info('Connect Stripe is available', { mode: /_live_/.test(stripeApp.appKey) ? 'live' : 'test' });
if (google || microsoft || workos) log.info('sign-in methods', { google: Boolean(google), microsoft: Boolean(microsoft), sso: Boolean(workos), directorySync: Boolean(workos?.webhookSecret) });
// The Enterprise Edition (src/ee/, Business Source License 1.1) is loaded only when WorkOS is configured: a hub
// without single sign-on runs MIT code only (enterprise.ts).
const enterprise = workos ? (await import('./ee/index.js')).enterprise : undefined;
const app = createHubApp({
  db, mailer, log, baseUrl, secure: config.https, trustProxy: config.trustProxy, hostedScan, ssoEveryPlan: config.ssoEveryPlan, ciIssuers: config.ciIssuers,
  ...(stripeApp ? { stripeApp } : {}), ...(encryptionKey ? { encryptionKey } : {}), ...(google ? { google } : {}), ...(microsoft ? { microsoft } : {}),
  ...(workos && enterprise ? { workos, enterprise } : {}),
  rateLimits: config.rateLimits, ssoRedirectOrigins: config.ssoRedirectOrigins,
  // Local-only (and container, published on this machine): answer only to this machine's names (DNS rebinding).
  ...(config.exposure === 'remote' ? {} : { allowedHosts: localHosts(baseUrl) }),
});

const notifier = new Notifier(db, mailer, log, encryptionKey);

// Scheduled jobs, claimed in the database (scheduler.ts): each runs once per period however many hub processes are
// up, and a restart neither skips a due run nor repeats one that just finished. A failure is logged under the job's
// name and kept in scheduled_jobs.last_error.
const jobs: Job[] = [
  {
    name: 'missed-runs',
    everyMs: 15 * 60_000,
    run: async () => {
      const n = await checkMissedRuns(db, notifier, baseUrl, new Date());
      if (n) log.info('missing-run alerts sent', { projects: n });
    },
  },
  // The weekly digest goes out on Mondays after 08:00 UTC; checking hourly is enough.
  {
    name: 'weekly-digest',
    everyMs: 3_600_000,
    run: async () => {
      const n = await sendWeeklyDigests(db, mailer, log, baseUrl, new Date());
      if (n) log.info('weekly digests sent', { emails: n });
    },
  },
  {
    name: 'retention-purge',
    everyMs: 24 * 3_600_000,
    run: async () => {
      log.info('retention purge', await purgeExpired(db));
      log.info('rate limit hits purged', { rows: await purgeRateLimits(db, new Date(), undefined, config.rateLimits) });
      // Each organization's audit chain, checked from its first entry (page views check only what came after).
      const orgs = await db.system((tx) => tx.query<{ id: string }>('select id from organizations'));
      let broken = 0;
      for (const o of orgs) {
        const r = await db.tenant(o.id, (tx) => checkAuditChain(tx, o.id, true));
        if (r.broken) { broken++; log.error('audit chain broken', { org: o.id, entry: r.broken.id }); }
      }
      log.info('audit chains checked', { organizations: orgs.length, broken });
    },
  },
];
if (hostedScan && encryptionKey) {
  const key = encryptionKey;
  jobs.push({
    name: 'hosted-scans',
    everyMs: 15 * 60_000,
    run: async () => {
      const n = await runDueScans({ db, encryptionKey: key, ...(stripeApp ? { stripeApp: { ...stripeApp, redirectUri: `${new URL(baseUrl).origin}/stripe/connected` } } : {}), now: () => new Date(), log, afterIngest: scanAlerts(db, notifier, baseUrl) });
      if (n) log.info('hosted scans run', { projects: n });
    },
  });
}
// HUB_SCHEDULER=0 turns the jobs off in this process (for example, web-only processes next to one that runs them).
const scheduler = config.scheduler ? startScheduler(db, jobs, log) : undefined;

// Always on an explicit address (listen.ts): 127.0.0.1 unless HUB_HOST says otherwise, which config.ts allows only
// with HUB_REMOTE_ACCESS=1 or inside a container.
const server = listen(app.fetch, config, (a) => log.info('listening', { host: a.address, port: a.port, exposure: config.exposure, baseUrl }));

// Containers and Render stop the hub with SIGTERM: stop taking requests, let those in flight finish, close the
// database, then exit. A second signal, or 10 seconds, exits at once.
let stopping = false;
const stop = (signal: string) => {
  if (stopping) process.exit(1);
  stopping = true;
  log.info('shutting down', { signal });
  setTimeout(() => process.exit(1), 10_000).unref();
  server.close(() => {
    (scheduler ? scheduler.stop() : Promise.resolve()).then(() => db.close()).catch(() => undefined).finally(() => process.exit(0));
  });
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
