# Security scanning

What runs, how to run it yourself, and what to do with a finding. The CI jobs are in `ci/security.gitlab-ci.yml`;
`SECURITY.md` has the summary.

## Set-up (once)

1. **Weekly schedule:** Build → Pipeline schedules → New, `0 6 * * 1` on `main`. That runs the whole-history secret
   scan, a fresh image scan, the ZAP scan, and Renovate.
2. **Renovate:** Settings → Access tokens → a project access token named `renovate`, role Developer, scopes `api`
   and `write_repository`. Add it as a masked, protected CI/CD variable `RENOVATE_TOKEN`. Optional: `GITHUB_COM_TOKEN`
   (a GitHub token with no scopes) for release notes. Instead of the CI job, Mend's hosted Renovate app for GitLab
   works too, with no token kept in GitLab.
3. **Registry cleanup:** Settings → Packages and registries → Cleanup policies: keep the 5 most recent `hub` tags.
   Each hub change pushes an image for the scans.
4. **Protect `main`:** Settings → Repository → Protected branches: no force push, merge through merge requests.

## Before a release

The maintainers' release checks run the same scanners, with the same images, on two things: the commits since the last
release, and the exact packages about to be published. They add checks on package contents, install scripts and
licences. A maintainer signs off a security review of the change before anything is published.

## Run them locally

All are containers, so Docker or Podman works. Run them from a clone on a Linux filesystem: rootless Podman cannot
read the repository on the NTFS drive.

```bash
# Secrets: the whole history
podman run --rm -v "$PWD":/repo -w /repo docker.io/zricethezav/gitleaks:v8.30.1 git --redact --config .gitleaks.toml .

# Code
podman run --rm -v "$PWD":/src -w /src docker.io/semgrep/semgrep:1.187.0 \
  semgrep scan --metrics=off --config p/typescript --config p/nodejs --config p/owasp-top-ten --error

# Dependencies
npm audit --omit=dev
podman run --rm -v "$PWD":/repo -w /repo ghcr.io/google/osv-scanner:v2.7.1 scan source --lockfile package-lock.json

# The hub image
podman build -f apps/hub/Dockerfile -t kirbege-hub . && podman save -o /tmp/hub.tar kirbege-hub
podman run --rm -v /tmp:/s docker.io/aquasec/trivy:0.77.0 image --input /s/hub.tar --severity HIGH,CRITICAL --ignore-unfixed

# The running hub (ZAP baseline)
podman network create zap; podman run -d --rm --name hub --network zap -e HUB_BASE_URL=http://hub:8787 kirbege-hub
mkdir -p /tmp/zap && cp ci/zap-baseline.conf /tmp/zap/ && chmod -R a+rw /tmp/zap
podman run --rm --network zap -v /tmp/zap:/zap/wrk ghcr.io/zaproxy/zaproxy:2.17.1 \
  zap-baseline.py -t http://hub:8787/ -c zap-baseline.conf -r report.html
```

## When a scan finds something

| Scanner | Real problem | False positive or accepted |
|---|---|---|
| gitleaks | **Revoke the key at the provider first**, then remove it from the code. It stays in git history, so treat it as public | A fake key in a test: add that exact value to `.gitleaks.toml`, never a whole folder. A fake already in pushed history under another name: rename it to an allowed one, and list each past finding (`commit:file:rule:line`) in `.gitleaksignore` |
| Semgrep | Fix it, and add a test that fails without the fix | `// nosemgrep: <rule-id>` on the line, with a comment saying why |
| npm audit / osv-scanner | Merge Renovate's fix, or `npm update <package>`. For a dependency of a dependency, an `overrides` entry in `package.json` | Development-only packages (the osv job is not blocking) wait for Renovate |
| Trivy | Rebuild (Debian fixes are applied at build time), or update the base image | `--ignore-unfixed` already skips what has no fix |
| ZAP | Fix the header or response in `apps/hub/src/app.ts`, and extend `apps/hub/test/headers.test.ts` | Add the rule to `ci/zap-baseline.conf` as `IGNORE`, with the reason above it |

## Results on 2026-12-06

- **gitleaks, whole history (22 commits):** no real secrets. Eleven fake test keys were allowed by value.
- **Semgrep:** one real finding, fixed. The hub's AES-GCM decryption did not fix the authentication tag length, so
  a truncated tag (down to 4 bytes) would have been accepted. Fixed in `apps/hub/src/secrets.ts`, with a test that
  fails without the fix. Also: GitHub Actions pinned by tag (Renovate pins them to digests), and Renovate's minimum
  release age (set to 7 days).
- **npm audit (production):** none. **osv-scanner (all):** 15 in development tools only (vitest and its
  tinypool, glob, minimatch, qs). Renovate's updates fix them.
- **Trivy (hub image):** 6 HIGH in Debian packages and 20 in the npm bundled with Node. Fixed: Debian updates are
  applied at build time, and npm and yarn are removed from the image. It is now clean of fixable HIGH and CRITICAL.
- **ZAP baseline:** 0 failures. Added `Permissions-Policy` and cross-origin isolation headers. Two warnings are
  accepted by design (`ci/zap-baseline.conf`). 66 checks pass.
