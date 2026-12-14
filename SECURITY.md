# Security

Kirbege's trust model (what it reads, what it never does, what the hub stores) is on the website at `/trust/`
(source: `apps/website/trust/index.html`).

## Reporting a vulnerability

Please report privately, never in a public issue: on GitHub, open the repository's **Security** tab and choose
**Report a vulnerability** (a private advisory only the maintainers see), or write to <support@kirbege.com>.
Especially:

- any way Kirbege could send a write request to a live billing account;
- a key, token or secret appearing in logs, reports or the hub's database in plaintext (including a hosted-scan
  Stripe test key or Stripe connection refresh token, which must only ever be stored encrypted);
- the "Connect Stripe" flow accepting a state another user started, a reused or expired state, or a redirect
  anywhere but the hub's own `/stripe/connected`;
- `kirbege ledger export` writing to a database, or a `next` link on the hub sending someone off-site;
- one hub organization seeing another's data.

You will get an answer within a week, and credit in the fix's release notes if you want it.

### What happens next

1. We confirm we received it and ask anything we need to reproduce it.
2. We assess severity and tell you our assessment and plan. Fixes for anything that could expose a customer's data
   or credentials, or write to a billing account, come before other work.
3. We fix it, release, and tell affected hosted customers where the law or our agreements require it.
4. We agree a disclosure date with you, normally once a fix is released; we ask you to wait until then.

### Testing in good faith

Research within these limits is welcome, and we will not pursue legal action against it or ask others to:
- test against your own installation, or your own organization on the hosted hub, never another customer's data;
- do not degrade the service (no load or denial-of-service testing), and do not use social engineering;
- if you reach data that is not yours, stop, do not keep or share it, and tell us.

This is our commitment as the project; it cannot authorize testing of third parties' systems (Stripe, Render, Neon
and others), and it does not override laws that apply to you. **(Wording to be confirmed by counsel.)**

The customer-facing summary of security controls is [docs/legal/SECURITY_OVERVIEW.md](docs/legal/SECURITY_OVERVIEW.md).

## How the code is checked

Free, open-source tools, run in the maintainers' GitLab CI (`ci/security.gitlab-ci.yml`; the public GitHub repository is
published from there, and `.github/workflows/ci.yml` runs the tests on GitHub); how to run them yourself and what to do with a
finding: [docs/security-scanning.md](docs/security-scanning.md).

| What | Tool | When |
|---|---|---|
| Secrets in commits | gitleaks | Every pipeline (its own commits); the whole history weekly |
| Code patterns (injection, weak crypto, risky Node APIs) | Semgrep, TypeScript, Node.js and OWASP Top 10 rules | Every pipeline |
| Known vulnerabilities in what ships | `npm audit --omit=dev` (blocking) | Every pipeline |
| Known vulnerabilities in every dependency, dev tools included | osv-scanner (reported) | Every pipeline |
| The hub's container image | Trivy (OS packages and `node_modules`; fails on fixable HIGH or CRITICAL) | Hub changes, `main`, weekly |
| The running hub, from outside | OWASP ZAP baseline (passive) | Weekly |
| Dependency updates and security fixes | Renovate merge requests; new releases wait 7 days, security fixes do not | Weekly |
| Each release | The scanners above on the new commits and on the exact packages about to be published, plus package contents, install scripts and licences; a security review of the change, signed off by a maintainer; after publishing, a check that npm serves byte-identical, signed packages | Before publishing |

The hub image runs as a non-root user, without npm or yarn, with Debian's security updates applied at build time.
