#!/usr/bin/env node
/**
 * Get the Kirbege Stripe App ready for Stripe's review (step 5 in apps/stripe-app/README.md).
 *
 *   node scripts/stripe-app-review.mjs --hub https://hub.example.com --site https://kirbege.example.com \
 *     [--contact support@example.com] [--manifest apps/stripe-app/stripe-app.json] [--out apps/stripe-app/review]
 *
 * What it does:
 *   1. Checks the app definition: OAuth, public distribution, read-only permissions (exactly the ones the hosted scan
 *      uses), redirect URI = <hub>/stripe/connected over HTTPS, a listing name Stripe allows, an icon >= 300x300 PNG.
 *   2. Checks the public pages Stripe asks for: privacy policy and support (reachable, no [placeholders] left), and
 *      the trust page.
 *   3. Checks the hub the reviewers will use: reachable over HTTPS, hosted scan on (HUB_HOSTED_SCAN=1), and
 *      Connect Stripe configured (its CSP allows Stripe's authorize page, which only happens with HUB_STRIPE_APP_*).
 *   4. Writes the listing text and reviewer instructions to <out>/listing.md, to paste into the Dashboard.
 *   5. Lists what it cannot check for you: the sandbox checks, real email delivery, and the submission itself.
 *
 * It only sends GET requests to your hub and website. It never calls Stripe and needs no keys.
 * Exit code: 0 when every automatic check passes, 1 otherwise.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({
  options: {
    hub: { type: 'string' },
    site: { type: 'string' },
    contact: { type: 'string' },
    manifest: { type: 'string', default: 'apps/stripe-app/stripe-app.json' },
    out: { type: 'string', default: 'apps/stripe-app/review' },
    offline: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
if (opt.help || (!opt.offline && (!opt.hub || !opt.site))) {
  console.log('Usage: node scripts/stripe-app-review.mjs --hub https://<hub> --site https://<website> [--contact <email>] [--offline]');
  process.exit(opt.help ? 0 : 2);
}

/** The reads the hosted scan makes (packages/stripe/src/scan.ts). Anything else in the manifest is a finding. */
const SCAN_PERMISSIONS = ['invoice_read', 'plan_read', 'billing_meter_read', 'billing_meter_event_read', 'subscription_read'];
/** Unverified: event summaries may be covered by billing_meter_read alone (see apps/stripe-app/README.md). */
const MAYBE_UNNEEDED = new Set(['billing_meter_event_read']);
const PLACEHOLDER_HOST = 'hub.kirbege.com';

const results = [];
const pass = (what) => results.push({ s: 'PASS', what });
const fail = (what, fix) => results.push({ s: 'FAIL', what, fix });
const warn = (what, fix) => results.push({ s: 'WARN', what, fix });
const check = (ok, what, fix) => (ok ? pass(what) : fail(what, fix));

// ------------------------------------------------------------------ 1. the app definition
const manifestPath = resolve(opt.manifest);
let manifest = {};
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  pass(`App definition reads as JSON (${opt.manifest})`);
} catch (err) {
  fail(`App definition reads as JSON (${opt.manifest})`, err.message);
}
check(manifest.stripe_api_access_type === 'oauth', 'Uses OAuth', 'Set "stripe_api_access_type": "oauth"');
check(manifest.distribution_type === 'public', 'Public distribution (needed for OAuth installs on real accounts)', 'Set "distribution_type": "public"');

const perms = (manifest.permissions ?? []).map((p) => p.permission);
const writes = perms.filter((p) => !p.endsWith('_read'));
check(writes.length === 0, 'Asks for read permissions only', `Remove: ${writes.join(', ')}`);
const extra = perms.filter((p) => !SCAN_PERMISSIONS.includes(p));
check(extra.length === 0, 'Asks for nothing the scan does not read', `Not used by the scan, remove: ${extra.join(', ')}`);
const missing = SCAN_PERMISSIONS.filter((p) => !perms.includes(p) && !MAYBE_UNNEEDED.has(p));
check(missing.length === 0, 'Asks for every read the scan makes', `Add: ${missing.join(', ')}`);
for (const p of perms.filter((x) => MAYBE_UNNEEDED.has(x))) warn(`${p}: not yet verified as needed`, 'Check in a sandbox whether meter usage totals work without it; drop it if they do');
const noPurpose = (manifest.permissions ?? []).filter((p) => !p.purpose || p.purpose.length < 20).map((p) => p.permission);
check(noPurpose.length === 0, 'Every permission explains why it is needed (users see this at install)', `Write a purpose for: ${noPurpose.join(', ')}`);

const name = String(manifest.name ?? '');
const banned = ['stripe', 'app', 'free', 'paid', 'rak', 'generator', 'api key', 'authenticator'].filter((w) => new RegExp(`\\b${w}\\b`, 'i').test(name));
check(name.length > 0 && name.length <= 35 && banned.length === 0, `Listing name "${name}" is allowed (35 characters or fewer, no Stripe/app/free/paid)`, banned.length ? `Remove: ${banned.join(', ')}` : 'Name must be 1 to 35 characters');

const redirects = manifest.allowed_redirect_uris ?? [];
const hubOrigin = opt.hub ? new URL(opt.hub).origin : undefined;
const expected = hubOrigin ? `${hubOrigin}/stripe/connected` : undefined;
check(redirects.length > 0 && redirects.every((u) => u.startsWith('https://') && !/localhost|127\.0\.0\.1|example\./.test(u)), 'Redirect URIs use HTTPS and a real host', 'Stripe rejects localhost and dummy URLs');
check(!redirects.some((u) => u.includes(PLACEHOLDER_HOST)), 'Redirect URI is not the placeholder', `Replace ${PLACEHOLDER_HOST} with your hub's host`);
if (expected) check(redirects[0] === expected, `First redirect URI is ${expected} (the hub sends this one)`, `Set allowed_redirect_uris[0] to ${expected}`);

// Icon: a PNG at least 300x300 (width and height are in the IHDR chunk, bytes 16-23).
const iconPath = manifest.icon ? join(dirname(manifestPath), manifest.icon) : undefined;
if (!iconPath || !existsSync(iconPath)) {
  fail('Icon file exists', `Add a PNG at ${iconPath ?? 'apps/stripe-app/icon.png'} (at least 300x300) and set "icon"`);
} else {
  const b = readFileSync(iconPath);
  const png = b.length > 24 && b.readUInt32BE(0) === 0x89504e47;
  const w = png ? b.readUInt32BE(16) : 0, h = png ? b.readUInt32BE(20) : 0;
  check(png && w >= 300 && h >= 300, `Icon is a PNG of at least 300x300 (${png ? `${w}x${h}` : 'not a PNG'})`, 'Export the icon as PNG, 300x300 or larger');
}

// ------------------------------------------------------------------ 2 and 3. pages and hub (GET only)
async function get(url) {
  try {
    const res = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': 'kirbege-review-check' }, signal: AbortSignal.timeout(15_000) });
    return { status: res.status, headers: res.headers, text: res.status < 300 ? await res.text() : '' };
  } catch (err) {
    return { status: 0, headers: new Headers(), text: '', error: err.cause?.code ?? err.message };
  }
}

if (opt.offline) {
  warn('Website and hub not checked (--offline)', 'Run again with --hub and --site once both are deployed');
} else {
  const site = new URL(opt.site).origin;
  check(site.startsWith('https://'), `Website uses HTTPS (${site})`, 'Stripe needs public HTTPS URLs for the privacy policy and support');
  for (const [path, label] of [['/privacy/', 'Privacy policy'], ['/support/', 'Support page'], ['/trust/', 'Trust page']]) {
    const r = await get(site + path);
    check(r.status === 200, `${label} is reachable (${site}${path})`, r.error ? `Could not connect: ${r.error}` : `HTTP ${r.status}: deploy the website`);
    if (r.status === 200 && path !== '/trust/') {
      const left = [...r.text.matchAll(/data-placeholder="(\w+)"/g)].map((m) => m[1]);
      check(left.length === 0, `${label} has no placeholders left`, `Fill in ${[...new Set(left)].join(', ')} in apps/website${path}index.html and redeploy`);
    }
  }

  check(hubOrigin.startsWith('https://'), `Hub uses HTTPS (${hubOrigin})`, 'Stripe needs an HTTPS redirect URI in live mode');
  const login = await get(`${hubOrigin}/login`);
  check(login.status === 200, 'Hub sign-in page is reachable', login.error ? `Could not connect: ${login.error}` : `HTTP ${login.status}`);
  // Signed out: 303 to /login when the hosted scan is on; 404 when it is off.
  const cb = await get(`${hubOrigin}/stripe/connected`);
  check(cb.status === 303, 'Hosted scan is on (HUB_HOSTED_SCAN=1)', cb.status === 404 ? 'Set HUB_HOSTED_SCAN=1 (and HUB_ENCRYPTION_KEY) and restart the hub' : `Unexpected HTTP ${cb.status || cb.error} from /stripe/connected`);
  const csp = login.headers.get('content-security-policy') ?? '';
  const formAction = /form-action ([^;]+)/.exec(csp)?.[1] ?? '';
  check(/https:\/\//.test(formAction), 'Connect Stripe is configured (HUB_STRIPE_APP_CLIENT_ID and HUB_STRIPE_APP_KEY)', 'Set both on the hub and restart it; see apps/hub/README.md');
  if (/https:\/\//.test(formAction) && !formAction.includes('https://marketplace.stripe.com')) {
    warn('The hub sends users to a test install link (HUB_STRIPE_APP_AUTHORIZE_URL)', 'Fine for testing; unset it once the app is published');
  }
}

// ------------------------------------------------------------------ 4. listing text
const hubUrl = hubOrigin ?? '<hub URL>';
const siteUrl = opt.site ? new URL(opt.site).origin : '<website URL>';
const purposes = (manifest.permissions ?? []).map((p) => `- \`${p.permission}\`: ${p.purpose}`).join('\n');
const listing = `# Kirbege: Stripe App listing and review notes

Generated by scripts/stripe-app-review.mjs. Paste each section into the app's listing in the Stripe Dashboard.
Read every line before you submit: it describes your product to Stripe and to your customers.

## Name
${name}

## Short description
Finds usage your Stripe meters counted but your invoices never billed.

## About
Kirbege checks usage-based billing. Connected to your Stripe account, it compares what each billing meter
counted with what the invoice for that period billed. It reports each difference as confirmed or potential, with a
price, and says how to recover it.

The app reads only: invoices, prices, billing meters and their usage totals, and subscriptions (for their free trials). It cannot change anything in your
account, it never issues refunds, credits or invoices, and it stores only its findings, not your invoices or customer
details. Disconnect it in Kirbege or uninstall it here at any time.

Kirbege is open source. You can also run it yourself, free, with your own usage records, for checks this app
cannot make on its own (usage your app never sent to Stripe).

## Pricing
CHECK BEFORE SUBMITTING: Stripe requires honest pricing with no surprise fees after install.
Draft, from the website's pricing section: "The hosted Kirbege hub is priced by the usage revenue it watches, from
$149 a month. Paid plans are not on sale yet: during early access the hub is free. Self-hosted Kirbege is free and
open source (MIT). No fee is ever a share of what Kirbege finds."

## Links
- Privacy policy: ${siteUrl}/privacy/
- Support: ${siteUrl}/support/${opt.contact ? `\n- Support email: ${opt.contact}` : ''}
- Website: ${siteUrl}/
- Security and trust model: ${siteUrl}/trust/

## Permissions (shown at install)
${purposes}

## Test instructions for Stripe's reviewers
Kirbege has no passwords: you sign in with a link sent by email, so any address you can receive mail at works.
Use a sandbox or test-mode Stripe account only.

1. Open ${hubUrl}/login, enter an email address you can receive, and open the link that arrives.
2. Create an organization (any name). This also creates a first project.
3. Optional, to see what findings look like: on the project overview, load the sample data. It shows four planted
   billing faults with their causes and recovery advice.
4. Go to Settings, Hosted Stripe scan, and click Connect Stripe on the project. Approve the read permissions in
   Stripe. You are sent back to Settings, which shows "Connected, test mode".
5. Click Scan now. The scan reads the last 35 days of invoices. A finding appears only where a metered invoice line
   billed less than its meter counted; an account without metered invoices gives an empty scan, which is expected.
6. To disconnect: Disconnect in Settings, then uninstall the app in the Stripe Dashboard.
`;
mkdirSync(resolve(opt.out), { recursive: true });
const listingPath = join(resolve(opt.out), 'listing.md');
writeFileSync(listingPath, listing);

// ------------------------------------------------------------------ report
const icon = { PASS: '✓', FAIL: '✗', WARN: '!' };
console.log('\nAutomatic checks\n');
for (const r of results) console.log(`  ${icon[r.s]} ${r.what}${r.fix ? `\n      → ${r.fix}` : ''}`);
console.log(`\nListing text and reviewer instructions: ${listingPath}`);
console.log(`
Still yours to do (this script cannot check them)
  - In a sandbox, through the External test link (apps/stripe-app/README.md, "Test before review"):
      · install, scan, then uninstall in Stripe: does the next scan say "Connect Stripe again"?
      · do meter usage totals need billing_meter_event_read?
      · does one install cover test and live mode, or does each need its own?
      · note the access token's format (the hub does not depend on it)
  - The hub sends real email (RESEND_API_KEY and HUB_EMAIL_FROM set, HUB_DEV_EMAIL_TO_LOG not set):
    sign in at the hub with a fresh address and check the link arrives.
  - Read listing.md, fix the pricing line, then submit in the Dashboard. Stripe replies by email in about
    4 business days; every later change to the app or listing is reviewed again.
`);
const failed = results.filter((r) => r.s === 'FAIL').length;
console.log(failed ? `${failed} check(s) failed.` : 'Every automatic check passed.');
process.exit(failed ? 1 : 0);
