# Contributing

Thanks for looking. Bug reports, provider facts and fixes are all welcome.

## Before you start

- **Security problems** go to [SECURITY.md](SECURITY.md), privately, never to a public issue.
- **A wrong finding** (a "confirmed" amount your data does not prove, or a loss that was missed) is the most useful
  report there is. Open an issue with the smallest ledger, send log and invoice that show it, with customer names and
  IDs replaced. Never attach real usage data or keys.
- **A provider fact that is wrong or out of date**: say what you saw and where (a sandbox run, a documentation page
  and its date). `packages/core/src/providers-matrix.ts` records the basis of every fact; "verified" there means
  someone ran it against the provider.
- For anything larger than a fix, open an issue first so the approach can be agreed before you write it.

## Working on the code

You need Node 22 or later.

```sh
npm ci
npm run typecheck
npm run lint
npm test          # every unit test; the hub's run on an embedded Postgres, no setup needed
npm run build     # the CLI, the hub and the GitHub Action bundle
npm run test:integration -- --quick   # with Docker: the hub image, Postgres and stubbed providers, end to end
```

`npm run test:integration` (without `--quick`) is the full end-to-end run for before a merge: run it when a change
touches what the CLI sends to a provider or the hub, or the hub's routes, because `npm test` does not. On GitHub it
runs on every pull request and every push to `main`.
[docs/testing/integration.md](docs/testing/integration.md) says how it works and how to add a test.

- `packages/core` is the engine and has no provider code; adapters (`packages/stripe`, `packages/metronome`,
  `packages/providers`) turn a provider's answers into its inputs. `packages/cli` is the command line, `apps/hub` the
  web app. Each folder's README says more.
- Money is integers in minor units or `decimal.js` values, never floating point. A test reads the sources and fails
  on a float where money is worked out (`packages/core/test/exact-arithmetic.test.ts`): use `exactMinor`, `addMinor`,
  `sumMinor`, `Decimal`, `isZero` or `sameAmount` from `@kirbege/core`. Each use it allows is listed there with its
  reason, and a test may not allow a tolerance on an amount (`toBeCloseTo`).
- Nothing may write to a live billing account. The clients refuse every non-GET request to one before it is sent;
  a change that weakens that will not be merged.
- Tests that make up their own cases (`npm run test:generated` runs them alone) use the same cases in every pipeline.
  `KIRBEGE_RUNS=20 KIRBEGE_SEED=20261219 npm run test:generated` runs twenty times as many from another seed base
  (`vitest.generated.ts`); a failure names the two values, and running with them again makes the same cases. Write
  the case that failed as a small test of its own, with its seed in the name.
- A fix comes with a test that fails without it. The engine's rules are also checked by mutation testing
  (`npm run mutation`, or the part that holds your change: `MUTATION_PART=events npm run mutation`, parts in
  `stryker.config.mjs`) and an accuracy benchmark (`npm run accuracy`); run them when you change `packages/core/src/engine`.
- If you change `packages/github-action/src`, run `npm run build` and commit `packages/github-action/dist`: CI checks
  that the bundle matches.
- Comments say why, in plain words. Lint must pass; there is no formatter, so match the code around your change.

## Pull requests

The public GitHub repository is published from the maintainers' own repository, one commit per release of changes.
So a pull request is not merged with the merge button: it is applied there, with you as its author, and reaches
GitHub with the next publish. Your pull request is then closed with a link to that commit.

## Licence

The repository is MIT, except `apps/hub/src/ee/`, which is under the Business Source License 1.1
(`apps/hub/src/ee/LICENSE`). By contributing you agree that your contribution is licensed under the licence of the
folder it changes. Code under MIT must not import from `apps/hub/src/ee/` (`apps/hub/src/enterprise.ts` explains the
seam, and a test enforces it).
