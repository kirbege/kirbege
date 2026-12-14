# Architecture and development

How the repository is laid out, how to build and test it, and the properties the test suite holds the engine to. How to send a change: [CONTRIBUTING.md](../CONTRIBUTING.md).

## Layout

```
packages/
  pricing-engine/   deterministic pricing calculator (exact decimals, no floats)
  core/             meter semantics, scenario runner, baselines, the reconciliation engine, reports
                    (the `/browser` entry has no Node dependencies: the website's Try it page runs it)
  cli/              the `kirbege` binary
  stripe/           Stripe client (test mode; live read-only with --allow-live-read), probe, scan, drift, import
  metronome/        read-only Metronome client: usage totals and invoices for `assure`
  providers/        read-only adapters for Lago, Orb, OpenMeter, Polar and Chargebee
  recorder/         the recorder server, the production send log and the usage ledger writer
  mcp/              read-only MCP server over reports and the hub
  github-action/    GitHub Action (bundled to dist/index.cjs; committed)
apps/
  hub/              history, dashboard and alerts for uploaded reports (self-hostable)
  stripe-app/       the Stripe App behind "Connect Stripe" (OAuth, read-only permissions)
  website/          site, guides and in-browser playground (Vite; `npm run site`)
examples/           runnable examples: revenue-assurance, migration, demo-company, recorder demos (Node and Python),
                    edge-cases (17), metronome-rules (13), metronome-tutorial (9), vbilling (12), webhook-handler,
                    backfill-and-corrections, gitlab-ci, reference-runs
docs/               the reference documentation (index: docs/README.md)
.github/workflows/ci.yml   tests, bundle freshness check, runs the action on the example
```

## Develop

```bash
npm install
npm test          # vitest; runs against sources, no build needed
npm run coverage  # the same with coverage; fails below 94% of lines or 80% of branches
npm run build     # tsc project references
npm run test:live # read real provider sandboxes and check the response shapes Kirbege depends on
                  # (STRIPE_SECRET_KEY test key, METRONOME_API_TOKEN, LAGO_API_KEY + LAGO_API_URL; each optional)
HUB_TEST_DATABASE_URL=postgres://... npx vitest run apps/hub   # the hub's tests on a real Postgres
```

`packages/core/test/invariants.test.ts` checks properties over 150 generated billing months (a consistent month has
no findings; row order changes nothing; a send log copied too early never creates a confirmed loss; one customer's
data never changes another's findings; confirmed never includes potential).

Requires Node 22 or newer.
