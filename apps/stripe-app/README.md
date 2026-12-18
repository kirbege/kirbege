# The Kirbege Stripe App

Lets a hosted hub's users **Connect Stripe** instead of pasting a key, and gives the account a page of its own in
the Dashboard that runs the scan there ("The full page in the Dashboard", below). It uses OAuth 2.0 and asks for
**read** permissions only, so Stripe itself refuses any write from it. The customer approves the permissions in
Stripe and can uninstall the app there at any time.

Source: Stripe's docs, read 2026-12-03 — [OAuth for Stripe Apps](https://docs.stripe.com/stripe-apps/api-authentication/oauth),
[permissions](https://docs.stripe.com/stripe-apps/reference/permissions), [publishing](https://docs.stripe.com/stripe-apps/publish-app),
[review requirements](https://docs.stripe.com/stripe-apps/review-requirements), [testing](https://docs.stripe.com/stripe-apps/test-app).

## What it reads

| Permission | Why |
|---|---|
| `invoice_read` | Finalized invoices and their usage lines |
| `plan_read` | The prices on those lines (Stripe calls the price permission `plan_*`) |
| `billing_meter_read` | The meters behind those prices |
| `billing_meter_event_read` | Each meter's usage totals for the period (event summaries) |
| `subscription_read` | The free-trial dates of a subscription, asked for with an invoice whose usage line charges nothing: Stripe counts usage in a trial and does not bill it |

Nothing else: no customers, no payment methods, no write permission of any kind. These are exactly the calls the
hosted scan makes (`packages/stripe/src/scan.ts`); add a permission here only when the scan needs a new read.
Unverified: whether event summaries need `billing_meter_event_read` or are covered by `billing_meter_read`. Check
it in a sandbox before submitting and drop the one that is not needed. Also unverified there: that `subscription_read` is
enough for an invoice to show its subscription (`expand`). Where it is not, such a line stays potential, never confirmed.

## Set it up (you, once)

1. Activate your Stripe account (an account can publish one app). Install the Stripe CLI (1.43.3 or later; follow
   the Stripe Apps docs for any extra CLI setup they ask for).
2. `stripe apps create kirbege`, then replace its `stripe-app.json` with the one here. Keep `id` unique to you,
   and replace the placeholder in `allowed_redirect_uris` (`hub.kirbege.com` is not a real host yet) with your hub's `https://<host>/stripe/connected` (HTTPS, no localhost: Stripe
   rejects those at review). The first URI is the default.
3. Add an `icon.png` (at least 300×300). `stripe apps upload`.
4. In the Dashboard, the app's **Settings** tab shows the client id (`ca_...`) and the install links.
5. Create a restricted key in **your** account with Write on **Connect OAuth** and nothing else. It is only used
   to exchange codes and refresh tokens.
6. Run the hub with:

   ```
   HUB_HOSTED_SCAN=1
   HUB_ENCRYPTION_KEY=...                 # already required
   HUB_STRIPE_APP_CLIENT_ID=ca_...
   HUB_STRIPE_APP_KEY=rk_live_...         # the Connect OAuth key from step 5
   ```

## The full page in the Dashboard

The app also has a page of its own in the Stripe Dashboard (viewport `stripe.dashboard.fullpage`, `src/views/FullPage.tsx`).
It runs the same scan as `kirbege scan` on the account it is installed in, inside the Dashboard: the requests go
through Stripe's own client for UI extensions (`src/scan/dashboardFetch.ts`) with the five read permissions above,
GET only, and the result stays in the page. Nothing is sent to Kirbege or stored anywhere.

Tabs: **Overview** (invoices checked, confirmed and potential amounts per currency kept apart, meters to
investigate, what the scan cannot see), **Findings** (one row per finding, each opening a detail page with the
reason and a link to the invoice), **Not compared** (lines read but not compared, and why).

The scan code comes from `@kirbege/stripe`. Stripe's bundler targets the browser, so `@kirbege/core` and
`@kirbege/stripe` mark the Node modules they import elsewhere as unavailable there (`browser` in their
`package.json`); the scan does not use them. `npm test` covers the page's logic and the adapter
(`apps/stripe-app/test/`); `npm run typecheck` checks the views against the installed SDK's types.

### Preview it

1. `stripe login` to the account (or sandbox) to preview in. Chrome or Firefox, not Safari.
2. `npm install` at the repository root, then `cd apps/stripe-app && stripe apps start`. Press Enter when asked to
   open the Dashboard, and allow the preview. The page reloads when a file changes, and is visible only while the
   command runs; nothing is installed.
3. In a sandbox with metered prices and finalized invoices, open the app's page and press **Run scan**.

Unverified until the first preview: whether `stripe apps start` builds this app from the npm workspace as it is
(the dependencies are installed at the repository root), and how large a bundle Stripe accepts (about 600 KB
minified).

## Test before review

Stripe's public install links only work once the app is published. Before that:

- Set `sandbox_install_compatible: true` (already set) and use the **External test** tab: up to 25 testers, each an
  admin of a sandbox or test-only account. Links from a sandbox upload work with sandbox accounts only.
- Point the hub at the test install link with `HUB_STRIPE_APP_AUTHORIZE_URL`, and use the matching key for the
  exchange: the docs say a test link is exchanged with the developer account's test key, a sandbox link with the
  app's sandbox key.

## Submit for review

Run the check first. It checks the app definition, the icon, the privacy and support pages, and the hub reviewers
will use. It then writes the listing text and reviewer instructions to `apps/stripe-app/review/listing.md`:

```
npm run stripe-app:review -- --hub https://<your hub> --site https://<your website> [--contact <support email>]
```

Fill in the placeholders in `apps/website/privacy/` and `apps/website/support/` first (operator name, contact
email, hosting provider): the check fails while any are left.

Listing needs: a name (35 characters or fewer; it cannot contain "Stripe", "app", "free" or "paid"), the icon, an
about section, honest pricing (no surprise fees after install), a privacy policy URL, a support contact, and test
credentials for a hub account the reviewers can sign in to (test data only: Stripe does not allow real accounts in
review). Stripe answers by email in about 4 business days. Any change to the app or listing is reviewed again.

## Not in Stripe's docs (verify in a sandbox, do not promise)

- Whether uninstalling the app stops the refresh token at once, and whether any webhook says it happened. The hub
  assumes nothing: a refused refresh (`invalid_grant`) clears the connection and shows "Connect Stripe again".
- Whether one install covers test and live mode, or each needs its own.
- The access token's format. The hub sends it as a Bearer token, takes the mode from the token response's
  `livemode`, and reads with GET only whatever the token turns out to be.
