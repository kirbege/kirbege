# Kirbege GitHub Action

Runs your Kirbege billing scenarios on every push and pull request. It fails the check when a scenario fails, or when an invoice total moves away from your committed baseline. On pull requests it posts a single comment and keeps it updated:

> ### ❌ Kirbege — billing-tests.yml
> 16 passed · 2 invoices changed (largest +14.17%)
>
> | | Scenario | Customer | Field | Before | After | Change |
> |---|---|---|---|---|---|---|
> | ❌ | usage crosses a graduated tier boundary | cus_a | total | 127.00 | 145.00 | +18.00 (+14.17%) |
> | ❌ | customer exceeds free allowance | cus_a | total | 44.00 | 47.00 | +3.00 (+6.82%) |

Everything runs inside the job. Nothing is sent anywhere except the PR comment, which goes to GitHub's own API.

## Usage

```yaml
name: Billing tests
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  pull-requests: write   # only needed for the PR comment

jobs:
  billing:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: Kirbege/action@v1
        with:
          config: billing-tests.yml
          baseline: billing-baseline.json   # optional
```

Create the baseline locally and commit it:

```bash
npx kirbege run billing-tests.yml --baseline billing-baseline.json --update-baseline
```

When a PR changes pricing on purpose, run the same command in the PR branch and commit the updated baseline. The diff to the baseline file then shows reviewers exactly which invoices changed.

## Inputs

| Input | Default | Description |
|---|---|---|
| `config` | `billing-tests.yml` | Scenario file |
| `baseline` | — | Baseline JSON. If set, changes beyond `tolerance` fail the check |
| `tolerance` | `0` | Allowed percent change vs the baseline. A change away from zero always fails |
| `comment` | `true` | Comment on PRs. A comment is created only when something failed or changed; an existing one is always updated |
| `junit-path` | `kirbege-results.xml` | Where to write the JUnit report (empty to skip) |
| `drill-result` | — | The folder (or `drill.json`) an earlier step wrote with `kirbege drill --out`. Its scorecard goes in the job summary and a pull request comment; a scenario that differs fails the check |
| `drill-fail-on` | `differs` | `never` reports the drill without failing the check |
| `working-directory` | `.` | Base directory for the paths above |
| `github-token` | `${{ github.token }}` | Token for the PR comment |

## Outputs

`passed`, `failed`, `errored`, `regressions`, `invoices-changed`, `largest-change` (e.g. `+14.17%`), `junit-path`;
with `drill-result`: `drill-differing`, `drill-not-run`.

## A drill of your usage reporting

[`kirbege drill`](../../docs/drill.md) runs your reporting code through seven failures around the end of a
billing period. Run it in a step of its own, with `--fail-on never` so this action does the reporting:

```yaml
- run: npx kirbege drill --period-start 2026-01-01T00:00:00Z --period-end 2026-02-01T00:00:00Z
       --out drill --fail-on never -- npm run test:billing-drill
- uses: Kirbege/action@v1
  with:
    drill-result: drill
```

The scorecard has one row a scenario, with units added up over customers and no customer ID. Each scenario that
differs is an error annotation that says what the reporting must do to pass. With `drill-result` set, `config` left
unset and no `billing-tests.yml` in the repository, the action reports the drill alone. A `config` that names a file
that is not there fails the check, drill or not. The drill has a comment of its own, apart from
the billing tests' comment.

## Behavior notes

- Failures and invoice changes appear as annotations, plus a report in the job summary.
- **Fork PRs:** GitHub gives fork PRs a read-only token, so the comment cannot be posted. The action logs a warning and the check result still reflects only your billing tests.
- One comment per config file, so you can run several configs in a single PR.

## Development

`dist/index.cjs` is an esbuild bundle of `src/` plus `@kirbege/core`, and it is committed because GitHub runs actions without installing dependencies. Rebuild with `npm run build` from the repo root. CI fails if the committed bundle is stale.

**Publishing:** GitHub Marketplace requires `action.yml` at the root of a dedicated public repository, so releases go
to [Kirbege/action](https://github.com/Kirbege/action). The maintainers' release step copies `action.yml`,
`dist/`, this README and the licence there, tags `vX.Y.Z` and moves the major tag (`v1`).
