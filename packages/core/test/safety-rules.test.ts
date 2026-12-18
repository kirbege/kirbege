/**
 * Repository guardrails for docs/legal/DEVELOPMENT_SAFETY_RULES.md: checks over the source tree that fail the build
 * when a change would quietly break one of the product's safety rules. Each failure names the rule. A failure is not
 * to be "fixed" by widening an allowlist here without the review the rule asks for: say so in the merge request.
 *
 * Behaviour is tested where it lives (the Stripe and Metronome clients refuse live writes: packages/stripe/test,
 * packages/metronome/test; the hub's tenant isolation and credential handling: apps/hub/test/legal-safeguards.test.ts).
 * These checks catch what a behavioural test cannot: a new code path that never goes through those clients.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

function files(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name === 'node_modules' || name === 'dist' || name === 'test' || name.startsWith('.')) continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (ext.test(name)) out.push(relative(ROOT, p));
    }
  };
  walk(join(ROOT, dir));
  return out;
}
// The Stripe App's views are .tsx: they run in the customer's Stripe Dashboard, with the app's permissions.
const SOURCES = [...files('packages', /\.ts$/), ...files('apps/hub/src', /\.ts$/), ...files('apps/stripe-app/src', /\.tsx?$/)].filter((f) => !f.endsWith('.d.ts'));

describe('rule 3: no write-capable billing provider integration without review', () => {
  /**
   * Every source file that sends an HTTP request other than GET, and why it may. A new one fails here: a write to a
   * billing provider needs the separate security and legal review the rules ask for before it is added.
   */
  const MAY_WRITE: Record<string, string> = {
    'packages/stripe/src/client.ts': 'the Stripe client: refuses every non-GET request in live mode before sending it',
    'packages/stripe/src/probe.ts': '`stripe probe`: test-mode keys only (assertTestKey), creates and removes its own test objects',
    'packages/stripe/src/oauth.ts': 'Connect Stripe token exchange with connect.stripe.com (OAuth), not the billing API',
    'packages/stripe/src/webhooks.ts': 'replays signed test webhooks to the customer\'s own endpoint, not to Stripe',
    // Approved in writing by the owner, 2026-12-14: Metronome moved onto the shared read-only client, which took over
    // its one non-GET path. The four Metronome files listed here before send nothing themselves now.
    'packages/providers/src/http.ts': 'the shared read-only client: GET, and POST only to the routes its adapter named as reads (postQuery; Metronome\'s READ_ONLY_POSTS, pinned below)',
    'packages/cli/src/hub-client.ts': 'uploads to the Kirbege hub the user configured, never to a billing provider',
    'packages/cli/src/assure.ts': 'uploads to the Kirbege hub (--upload), never to a billing provider',
    'packages/cli/src/stripe-commands.ts': 'uploads to the Kirbege hub (scan --upload), never to Stripe',
    'packages/recorder/src/log.ts': 'the recorder forwards the customer\'s own events to the provider they configured, in test setups',
    'packages/recorder/src/server.ts': 'the recorder proxy (test harness the customer runs)',
    'packages/github-action/src/comment.ts': 'posts the report as a pull request comment on GitHub',
    'apps/hub/src/oidc.ts': 'sign-in token exchange with Google and Microsoft',
    'apps/hub/src/ee/workos.ts': 'single sign-on token exchange with WorkOS',
    'apps/hub/src/mail.ts': 'sends email through Resend',
    'apps/hub/src/notify.ts': 'posts alerts to the Slack webhook an admin added',
    'apps/hub/src/app.ts': 'route definitions (app.post), not outgoing requests',
    'apps/hub/src/routes/account.ts': 'route definitions and the sign-in token exchange',
  };
  const WRITE = /'(POST|PUT|PATCH|DELETE)'|method: ?["'](POST|PUT|PATCH|DELETE)["']/;

  it('only reviewed files send anything but GET', () => {
    const writers = SOURCES.filter((f) => WRITE.test(read(f)));
    expect(writers.filter((f) => !(f in MAY_WRITE)), 'a new file sends non-GET requests: review it under rule 3 and list it here with the reason').toEqual([]);
  });

  it('no code calls a Stripe endpoint that moves money or changes an invoice or subscription', () => {
    const MONEY = /\/v1\/(refunds|charges|payment_intents|setup_intents|credit_notes|subscriptions|subscription_items|subscription_schedules|invoiceitems|payouts|transfers|customers\/[^'"`]*\/balance_transactions)|\/v1\/invoices\/[^'"`]*\/(finalize|pay|void|send|mark_uncollectible)/;
    const hits = SOURCES.filter((f) => MONEY.test(read(f)));
    expect(hits, 'rules 1 and 2: Kirbege never changes invoices, charges, refunds or subscriptions').toEqual([]);
  });

  it('the Metronome client allows exactly the known read-only POST queries', () => {
    const src = read('packages/metronome/src/client.ts');
    const set = /READ_ONLY_POSTS = new Set\(\[([\s\S]*?)\]\)/.exec(src)![1]!;
    const routes = [...set.replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    expect(routes, 'adding a POST route to Metronome needs the rule 3 review: confirm in Metronome\'s docs that it only reads').toEqual([
      '/v1/contract-pricing/products/get', '/v1/contract-pricing/rate-cards/get', '/v1/contract-pricing/rate-cards/getRates', '/v1/usage', '/v1/usage/groups',
      // Approved in writing by the owner, 2026-12-09: contract overrides, commits and credits for assure.
      '/v2/contracts/list',
    ].sort());
  });

  it('only the Metronome client gives the shared read-only client routes to POST to, and only its readers use them', () => {
    // The shared client POSTs to nothing unless its adapter names read-only routes when it builds it. One adapter may.
    const naming = SOURCES.filter((f) => /readOnlyPosts/.test(read(f))).sort();
    expect(naming, 'rule 3: a second provider with POST reads needs the same review as a new POST route').toEqual(['packages/metronome/src/client.ts', 'packages/providers/src/http.ts']);
    const posting = SOURCES.filter((f) => /\.postQuery\s*[<(]/.test(read(f))).sort();
    expect(posting).toEqual(['packages/metronome/src/contracts.ts', 'packages/metronome/src/pricing.ts', 'packages/metronome/src/reconcile.ts']);
    // The list is given to the client as it stands in the Metronome client, not a copy that could drift from the pinned one.
    expect(read('packages/metronome/src/client.ts')).toMatch(/readOnlyPosts: READ_ONLY_POSTS\b/);
    // The shared client has one sender, and its method is GET or the checked POST: no other method is written in it.
    const http = read('packages/providers/src/http.ts');
    expect([...http.matchAll(/'(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)'/g)].map((m) => m[1]).filter((m) => m !== 'GET' && m !== 'POST')).toEqual([]);
    expect(http.match(/#send<T>\('POST'/g)).toHaveLength(1);
    expect(http).toMatch(/if \(!this\.#readOnlyPosts\.has\(route\)\) throw new ProviderSafetyError[^\n]*\n\s*return this\.#send<T>\('POST'/);
  });

  it('the Stripe App reads Stripe only through the Kirbege client, never the Stripe SDK', () => {
    // The SDK is installed for the Dashboard's HTTP client; called directly, it could send any request the app's
    // permissions allow, past the client's GET-only refusal and this file's checks.
    const app = SOURCES.filter((f) => f.startsWith('apps/stripe-app/src/'));
    expect(app.length, 'the Stripe App sources were not found: this check reads nothing').toBeGreaterThan(0);
    const direct = app.filter((f) => /from ['"]stripe['"]|require\(['"]stripe['"]\)|\.stripe\.com/.test(read(f)) && !f.endsWith('dashboardFetch.ts'));
    expect(direct, 'rule 3: Stripe App code must go through StripeClient and dashboardFetch').toEqual([]);
  });

  it('the Stripe App asks only for read permissions', () => {
    const manifest = JSON.parse(read('apps/stripe-app/stripe-app.json')) as { permissions: { permission: string }[] };
    expect(manifest.permissions.filter((p) => !p.permission.endsWith('_read')).map((p) => p.permission)).toEqual([]);
  });
});

describe('rule 4: no plaintext credentials', () => {
  it('every hub column that holds a credential is a hash, ciphertext, hint or public key', () => {
    const sql = files('apps/hub/migrations', /\.sql$/).map(read).join('\n');
    const columns = [...sql.matchAll(/\b([a-z_]*(?:key|token|secret|password|refresh|webhook)[a-z_]*|target_[a-z_]+) (?:text|bytea|jsonb)\b/g)].map((m) => m[1]!);
    const allowed = /(_hash|_encrypted|_hint)$|^public_key$|^target_(encrypted|hint)$/;
    expect([...new Set(columns)].filter((c) => !allowed.test(c)), 'store a credential only encrypted (secrets.ts) or hashed').toEqual([]);
  });
});

describe('rule 13: no licensing changes without explicit authorization', () => {
  // A change to either licence text fails here on purpose. Update the hash only with the owner's written approval,
  // and record it in docs/legal/LICENSING.md.
  const sha = (p: string) => createHash('sha256').update(read(p)).digest('hex');
  it('the MIT licence and the Business Source License for apps/hub/src/ee/ are unchanged', () => {
    // Pinned inline, not as a snapshot: `vitest -u` must not be able to accept a licence change by accident.
    expect({ root: sha('LICENSE'), ee: sha('apps/hub/src/ee/LICENSE') }).toEqual({
      root: 'ff614eac4e2c0d7b62599f4c5eb4bacfb7593a19770305f76ba1fb1fbb1de4a7',
      ee: '882b2d648cdc16d52450a441f22b440c67dad88e61027cfb68ecd24c09903ec3',
    });
  });

  it('nothing outside apps/hub/src/ee/ claims the Business Source License, and the Enterprise Edition code stays inside it', () => {
    const outside = SOURCES.filter((f) => !f.startsWith('apps/hub/src/ee/') && /Business Source License/.test(read(f)) && !/enterprise\.ts$|config\.ts$|app\.ts$|server\.ts$/.test(f));
    expect(outside).toEqual([]);
  });
});

describe('rules 7 and 8: no unsupported guarantees or certifications on the website', () => {
  const pages = files('apps/website', /\.html$/).filter((f) => !f.includes('/dist/') && !f.startsWith('apps/website/og/'));
  const BANNED: [RegExp, string][] = [
    [/guarantee[ds]? (?:revenue|recovery|accuracy|detection|compliance)/i, 'a guarantee of results'],
    [/100\s?% (?:accura|detect|coverage|of discrepancies)/i, 'a 100% claim'],
    [/(?:catch|detect|find)(?:es)? every (?:discrepancy|leak|error)/i, 'a claim to detect everything'],
    [/never miss(?:es)? /i, 'a claim to detect everything'],
    [/zero risk|risk[- ]free/i, 'zero risk'],
    [/SOC ?2 (?:certified|compliant|type)|ISO ?27001 certified|GDPR[- ]compliant|PCI[- ](?:DSS )?compliant/i, 'a certification or compliance claim'],
    [/(?:certified|approved|endorsed) by (?:Stripe|Metronome|Orb|Lago|Chargebee)/i, 'a provider endorsement'],
    [/(?:Stripe|Metronome|Orb|Lago) (?:partner|certified)/i, 'a provider endorsement'],
    // Over-billing: Kirbege reports what the data shows after the fact. It stops no charge and finds no fixed share.
    [/protect(?:s|ed|ing)?\b[^.]{0,60}\bfrom (?:over-?billing|over-?charg|billing errors)/i, 'a claim to protect from over-billing'],
    [/(?:prevent|stop|eliminate|block)(?:s|ed|ing)? (?:all |any )?(?:over-?billing|over-?charg|double[- ]billing|billing errors)/i, 'a claim to prevent over-billing'],
    [/never (?:over-?bill|over-?charge|double[- ]bill)|no more (?:over-?billing|over-?charg)/i, 'a claim that customers are never over-billed'],
    [/(?:every|all|any) (?:over-?charge|over-?billing|duplicate charge)s?\b(?! finding)/i, 'a claim to find every over-charge'],
    [/(?:audit-?proof|dispute-?proof|bills? (?:are|is) (?:always )?(?:correct|accurate|right)\b)/i, 'a claim that bills are correct'],
  ];
  it('no page makes a claim the product cannot support', () => {
    const found: string[] = [];
    for (const p of pages) {
      const text = read(p).replace(/<[^>]+>/g, ' ');
      for (const [re, what] of BANNED) if (re.test(text)) found.push(`${p}: ${what} (${re.exec(text)![0]})`);
    }
    expect(found).toEqual([]);
  });

  it('the over-billing patterns catch the phrases they are for, and leave the site\'s own wording alone', () => {
    const hit = (text: string) => BANNED.some(([re]) => re.test(text));
    for (const bad of [
      'Kirbege protects your customers from over-billing.',
      'Protect revenue and customers from overcharges.',
      'Prevent over-billing before it happens.',
      'Stops double billing.',
      'Never over-bill a customer again.',
      'Catches every over-charge.',
      'Know your bills are correct.',
    ]) expect(hit(bad), bad).toBe(true);
    for (const fine of [
      'Find the over-charge before your customer does.',
      'It shows each customer billed for more than you recorded.',
      'A count above your records is potential, never confirmed on its own.',
      'Every over-billing finding says what it rests on.',
      'It reports what your data shows; it does not stop a charge.',
    ]) expect(hit(fine), fine).toBe(false);
  });
});
