/**
 * Runs Kirbege the way a user does: the `kirbege assure` command (packages/cli), once per meter, with
 *
 *   --ledger           the source adapter's export of the application (adapters.ts)
 *   --recording        the billing pipeline's send log
 *   --customer-map     the account → Stripe customer mapping
 *   --usage-from stripe / --invoices-from stripe   read through Kirbege's own Stripe client, GET only, with a
 *                      test-mode key, from the read-only stub (servers.ts) instead of api.stripe.com
 *   --credits          the prepaid balances, for the meter whose subscription carries credit
 *
 * The command runs in-process (its `main`), with STRIPE_API_URL pointing its Stripe client at the stub over a real
 * socket, as a user would point it at a proxy: no product code is changed or bypassed. Nothing of Kirbege's pricing is used to make expectations.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AssuranceReport } from '@kirbege/core';
import { main } from '../../../packages/cli/src/cli.js';
import { ledgerCsv, type LedgerRow } from './adapters.js';
import { CONTRACT, CREDIT_APP, CURRENCY } from './contract.js';
import { CUSTOMERS, METERS, NOW, type MeterId } from './model.js';

/** The plan, in Kirbege's config format, for one meter. */
export function kirbegeConfig(meter: MeterId): string {
  const c = CONTRACT[meter];
  const tiers = (ts: { upTo: number | null; unitPrice: string }[]) => ts.map((t) => ({ upTo: t.upTo ?? 'inf', unitPrice: t.unitPrice }));
  const usage = c.price.model === 'per_unit' ? { type: 'per_unit', unitPrice: c.price.unitPrice } : { type: c.price.model, tiers: tiers(c.price.tiers) };
  // JSON is YAML: written as JSON so no YAML writer is needed.
  return JSON.stringify({
    version: 1,
    meter: { eventName: c.eventName, profile: 'stripe', unit: c.unit },
    plans: { [meter]: { currency: CURRENCY, usage, stripe: { price: c.stripePrice } } },
  }, null, 2) + '\n';
}

export interface MeterRun {
  meter: MeterId;
  report: AssuranceReport;
  exitCode: number;
  stderr: string;
  ms: number;
}

export interface RunInputs {
  dir: string;
  ledger: readonly LedgerRow[];
  recording: string;
  stripeUrl: string;
}

export async function runKirbege(inp: RunInputs): Promise<MeterRun[]> {
  mkdirSync(inp.dir, { recursive: true });
  const rec = join(inp.dir, 'recording.jsonl');
  writeFileSync(rec, inp.recording);
  const map = join(inp.dir, 'customers.csv');
  writeFileSync(map, ['account_id,stripe_customer_id,name', ...CUSTOMERS.map((c) => `${c.account},${c.stripe},${c.name}`)].join('\n') + '\n');
  const credits = join(inp.dir, 'credits.csv');
  writeFileSync(credits, ['customer,balance', ...CUSTOMERS.filter((c) => c.credit).map((c) => `${c.account},${c.credit}`)].join('\n') + '\n');
  const out: MeterRun[] = [];
  for (const meter of METERS) {
    const cfg = join(inp.dir, `kirbege-${meter}.yml`);
    writeFileSync(cfg, kirbegeConfig(meter));
    const ledger = join(inp.dir, `ledger-${meter}.csv`);
    writeFileSync(ledger, ledgerCsv(inp.ledger.filter((r) => r.event_type === meter)));
    const report = join(inp.dir, `report-${meter}.json`);
    // Credit is checked on the first meter of the credited subscription: the credit check compares the invoice's
    // credit with that run's usage lines, so it is given to one run only.
    const withCredits = CONTRACT[meter].source === CREDIT_APP && meter === 'posthog_events';
    let stderr = '';
    const t = performance.now();
    // A made-up test key in two parts: whole, it has the shape of a real one and GitHub refuses the push.
    const FAKE_KEY = 'sk_' + 'test_51FakeReferenceWorkloads';
    const exitCode = await main([
      'assure', '-c', cfg, '--ledger', ledger, '--period', '2026-11', '--recording', rec, '--customer-map', map,
      '--usage-from', 'stripe', '--invoices-from', 'stripe', ...(withCredits ? ['--credits', credits] : []),
      '--fail-on', 'never', '-o', report,
    ], {
      stdout: () => {}, stderr: (s) => { stderr += s; }, color: false,
      env: { STRIPE_SECRET_KEY: FAKE_KEY, STRIPE_API_URL: inp.stripeUrl }, now: () => new Date(NOW),
    });
    const ms = performance.now() - t;
    if (exitCode !== 0) throw new Error(`kirbege assure (${meter}) exited ${exitCode}: ${stderr.slice(0, 2000)}`);
    out.push({ meter, report: JSON.parse(readFileSync(report, 'utf8')) as AssuranceReport, exitCode, stderr, ms });
  }
  return out;
}
