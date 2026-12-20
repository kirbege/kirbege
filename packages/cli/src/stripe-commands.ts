
import { writeFileSync } from 'node:fs';
import type { Command } from 'commander';
import { ConfigError, } from '@kirbege/core';
import { formatDrafts, formatProbe, formatScan, formatWebhookChecks, listStripeDrafts, runStripeProbe, runWebhookChecks, scanStripe, scanToReports, StripeClient, WebhookTargetError, } from '@kirbege/stripe';
import { makeStripeClient, providerAddress } from './assure.js';
import { hubRequest, hubTarget } from './hub-client.js';
import { EXIT, nowOf, type Io } from './io.js';

/** `kirbege scan`, and with --drafts the list of draft invoices. */
export function registerScanCommands(program: Command, io: Io, setCode: (c: number) => void): void {
  program
    .command('scan')
    .helpGroup('Start here:')
    .description('One command, no config: read a Stripe account (GET only) and find usage the meters counted but the invoices did not bill. Reads STRIPE_SECRET_KEY (test key, or a restricted rk_live_ key with --allow-live-read). Ends with exit code 1 when it finds a confirmed gap: that is its result, not an error.')
    .option('--days <n>', 'scan invoices finalized in the last n days (default 365: a first scan covers the past year; use --days 35 for a daily or monthly run)', '365')
    .option('--max-invoices <n>', 'stop after this many invoices (default: no limit; every invoice in the window is read)')
    .option('--test-clock <id>', "test mode: scan the customers on this test clock, at the clock's time (Stripe leaves test-clock invoices out of its invoice list)")
    .option('--drafts', "instead of scanning, list Stripe's draft invoices and the time left before Stripe finalizes each, from Stripe's own schedule: until then, usage for the period can still be billed the normal way")
    .option('--json', 'print the result as JSON')
    .option('-o, --output <scan.json>', 'also write the result as JSON to this file, as assure -o does')
    .option('--allow-live-read', 'allow a restricted LIVE key (rk_live_) for read-only access; nothing is ever written to a live account')
    .option('--upload', 'upload the findings to the Kirbege hub (KIRBEGE_HUB_TOKEN), one report per currency. Never your keys')
    .option('--hub-url <url>', 'the hub (default: KIRBEGE_HUB_URL)')
    .action(async (opts: { days: string; maxInvoices?: string; testClock?: string; drafts?: boolean; json?: boolean; output?: string; allowLiveRead?: boolean; upload?: boolean; hubUrl?: string }) => {
      const days = Number(opts.days), maxInvoices = opts.maxInvoices === undefined ? undefined : Number(opts.maxInvoices);
      if (!Number.isInteger(days) || days < 1 || days > 400) throw new ConfigError('--days must be a whole number from 1 to 400');
      if (maxInvoices !== undefined && (!Number.isInteger(maxInvoices) || maxInvoices < 1)) throw new ConfigError('--max-invoices must be a positive whole number');
      const client = makeStripeClient(io, Boolean(opts.allowLiveRead));
      if (opts.drafts) {
        if (opts.upload) throw new ConfigError('--drafts lists draft invoices and has no findings to upload');
        const drafts = await listStripeDrafts(client, { now: nowOf(io), maxInvoices: maxInvoices ?? 1000, ...(opts.testClock ? { testClock: opts.testClock } : {}) });
        if (opts.output) writeFileSync(opts.output, `${JSON.stringify(drafts, null, 2)}\n`);
        io.stdout(opts.json ? `${JSON.stringify(drafts, null, 2)}\n` : formatDrafts(drafts));
        return;
      }
      const result = await scanStripe(client, { now: nowOf(io), days, ...(maxInvoices !== undefined ? { maxInvoices } : {}), ...(opts.testClock ? { testClock: opts.testClock } : {}) });
      if (opts.output) writeFileSync(opts.output, `${JSON.stringify(result, null, 2)}\n`);
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatScan(result));
      if (opts.upload) {
        const target = hubTarget(opts.hubUrl, io.env ?? process.env);
        for (const report of scanToReports(result, nowOf(io).toISOString())) {
          const up = await hubRequest(io, target, 'POST', '/api/v1/reports', JSON.stringify(report)) as { url?: string };
          io.stderr(`Uploaded the ${String(report.currency).toUpperCase()} findings${up.url ? `: ${up.url}` : ''}\n`);
        }
      }
      const confirmed = result.findings.filter((f) => f.confidence === 'confirmed').length;
      // Said in words, on standard error, as assure does: a first scan that ends with 1 otherwise reads as a crash, and
      // with --json nothing else on the screen says what happened.
      if (confirmed) io.stderr(`Exit code 1: ${confirmed} confirmed ${confirmed === 1 ? 'finding' : 'findings'}. The scan itself completed: the 1 is its result, so that a scheduled job can fail on it.\n`);
      setCode(confirmed ? EXIT.failed : EXIT.ok);
    });
}

/** `kirbege stripe …`. */
export function registerStripeCommands(program: Command, io: Io, _defaultConfig: string, setCode: (c: number) => void): void {
  const stripe = program.command('stripe').helpGroup('Providers:').description('Stripe test mode: send edge-case meter events and compare what Stripe records with Kirbege\'s prediction (stripe probe)');
  stripe
    .command('probe')
    .description('Send edge-case meter events to Stripe test mode and compare what Stripe records with Kirbege\'s prediction. Reads STRIPE_SECRET_KEY (sk_test_/rk_test_ only).')
    .option('--timeout <seconds>', 'how long to wait for Stripe to process events', '300')
    .option('--min-wait <seconds>', 'keep watching at least this long, to catch late double counts', '60')
    .option('--keep', 'keep the test customers and meter instead of cleaning up')
    .option('--json', 'print the result as JSON')
    .action(async (opts: { timeout: string; minWait: string; keep?: boolean; json?: boolean }) => {
      const env = io.env ?? process.env;
      const client = new StripeClient(env.STRIPE_SECRET_KEY ?? env.STRIPE_API_KEY, { ...(io.fetch ? { fetch: io.fetch } : {}), ...providerAddress(io, 'Stripe', 'STRIPE_API_URL') });
      const result = await runStripeProbe(client, {
        timeoutSeconds: Number(opts.timeout),
        minWaitSeconds: Number(opts.minWait),
        ...(opts.keep ? { keep: true } : {}),
        ...io.probe,
        log: (l) => io.stderr(`${l}\n`),
      });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatProbe(result));
      setCode(result.cases.every((c) => c.match) ? EXIT.ok : EXIT.failed);
    });

  stripe
    // Not part of usage reconciliation: kept working, left out of help.
    .command('webhooks', { hidden: true })
    .description('Play Stripe against your webhook endpoint in a test environment: signatures, duplicates, redelivery after a timeout, out-of-order updates, unhandled types, speed. Reads STRIPE_WEBHOOK_SECRET (the endpoint\'s test whsec_).')
    .requiredOption('--url <url>', 'your webhook endpoint, e.g. http://localhost:4242/webhooks')
    .option('--state-url <url>', 'test-only endpoint returning JSON of what the handler did (enables the duplicate, redelivery and order checks)')
    .option('--reset-url <url>', 'test-only endpoint (POST) resetting that state')
    .option('--customer <id>', 'customer ID to put in the events (one your test environment knows)')
    .option('--subscription <id>', 'subscription ID to put in the events')
    .option('--timeout <seconds>', 'how long an answer may take', '10')
    .option('--test-environment', 'confirm a non-local URL is a test environment (signed events can trigger real side effects)')
    .option('--json', 'print the result as JSON')
    .action(async (opts: { url: string; stateUrl?: string; resetUrl?: string; customer?: string; subscription?: string; timeout: string; testEnvironment?: boolean; json?: boolean }) => {
      const env = io.env ?? process.env;
      const secret = env.STRIPE_WEBHOOK_SECRET;
      if (!secret) throw new WebhookTargetError('Set STRIPE_WEBHOOK_SECRET to the endpoint\'s test signing secret (whsec_...)');
      const result = await runWebhookChecks({
        url: opts.url, secret, timeoutMs: Number(opts.timeout) * 1000, allowRemote: Boolean(opts.testEnvironment),
        ...(opts.stateUrl ? { stateUrl: opts.stateUrl } : {}), ...(opts.resetUrl ? { resetUrl: opts.resetUrl } : {}),
        ...(opts.customer ? { customer: opts.customer } : {}), ...(opts.subscription ? { subscription: opts.subscription } : {}),
        ...(io.webhookFetch ? { fetch: io.webhookFetch } : {}),
      });
      io.stdout(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatWebhookChecks(result));
      setCode(result.ok ? EXIT.ok : EXIT.failed);
    });
}
