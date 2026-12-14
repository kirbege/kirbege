# Licensing

Which licence governs each part of Kirbege, as the repository stands in December 2026. This describes the
existing model; it does not change it. Ambiguities are marked **for counsel** and are not resolved here.

## Matrix

| Component | Path | Licence | Notice file | Distributed as |
|---|---|---|---|---|
| Pricing engine | `packages/pricing-engine` | MIT | `LICENSE` in package | npm `@kirbege/pricing-engine` |
| Core | `packages/core` | MIT | `LICENSE` in package | npm `@kirbege/core` |
| Stripe adapter | `packages/stripe` | MIT | `LICENSE` in package | npm `@kirbege/stripe` |
| Metronome adapter | `packages/metronome` | MIT | `LICENSE` in package | npm `@kirbege/metronome` |
| Other providers | `packages/providers` | MIT | `LICENSE` in package | npm `@kirbege/providers` |
| Recorder | `packages/recorder` | MIT | `LICENSE` in package | npm `@kirbege/recorder` |
| CLI | `packages/cli` | MIT | `LICENSE` in package | npm `kirbege` |
| MCP server | `packages/mcp` | MIT | `LICENSE` in package | npm `@kirbege/mcp` |
| GitHub Action | `packages/github-action` | MIT | `LICENSE` | GitHub `Kirbege/action` |
| Hub (everything but `ee/`) | `apps/hub` except `apps/hub/src/ee/` | MIT (root `LICENSE`) | root `LICENSE` | Source; container image built by the operator |
| Hub Enterprise Edition: single sign-on, directory sync | `apps/hub/src/ee/` | Business Source License 1.1; Additional Use Grant: none; Change License: MIT; Change Date: four years after each version's publication | `apps/hub/src/ee/LICENSE` | Source |
| Website | `apps/website` | MIT; fonts IBM Plex under the SIL Open Font License 1.1 (`apps/website/src/fonts/OFL.txt`) | root `LICENSE` | kirbege.com |
| Stripe App manifest | `apps/stripe-app` | MIT | root `LICENSE` | Stripe App Marketplace (not yet published) |
| Documentation, examples | `docs/`, `examples/` | MIT | root `LICENSE` | Source |

The root `LICENSE` states the `ee/` exception. A test (`apps/hub/test/licence-boundary.test.ts`) keeps MIT code from
importing `ee/`; the hub loads `ee/` only when WorkOS is configured (`apps/hub/src/enterprise.ts`). Another
(`packages/core/test/safety-rules.test.ts`) pins both licence texts, so a change needs a deliberate edit.

Licence changes approved by the owner:

- 2026-12-13: product renamed from Billconcile to Kirbege. In every `LICENSE` (root, `apps/hub/src/ee/`, each package
  and client) "The Billconcile authors" became "The Kirbege authors", the BUSL Licensed Work names the Kirbege
  repository, and its support address is https://kirbege.com/support/. No terms changed. The pinned hashes were
  updated with the owner's written approval.

## Dependencies

Production dependencies of the published packages and the hub (`npm ls --omit=dev`, December 2026): 128 MIT,
10 ISC, 3 BSD-3-Clause, 2 Apache-2.0 (PGlite, reflect-metadata), 2 0BSD, 1 BSD-2-Clause. All are permissive and
compatible with MIT and BUSL distribution, given their notices are preserved. No copyleft licence is in the
production tree. The release preflight checks package licences on every release.

`apps/hub/package.json` says `"license": "SEE LICENSE IN README.md"`. The hub is not published to npm (`private`), so
this matters little, but the README is not where the licence is: **suggested fix (needs owner approval, rule 13)**:
point it at the root `LICENSE` and `src/ee/LICENSE`.

## Public statements, checked

| Where | Says | Matches? |
|---|---|---|
| Website footer (every page) | MIT; the hub's single sign-on under BUSL 1.1 | Yes (corrected December 2026: it said MIT only) |
| Pricing page | Self-run is MIT; SSO self-hosted needs a licence | Yes |
| `CONTRIBUTING.md` | Contributions take the licence of the folder they change | Yes, see below |
| `apps/hub/src/config.ts` | Setting WorkOS loads BUSL code; production use needs a commercial licence | Yes |

## For counsel

1. **Licensor identity.** Both licences name "The Kirbege authors" as copyright holder and BUSL Licensor. That is
   not a legal person; a commercial licence for `ee/` needs a party that can grant it. Consider naming the operating
   entity (Simply Technical, or a future company) and documenting the transfer of rights from the author.
2. **Inbound contributions to `ee/`.** Contributions are licensed "under the licence of the folder" (inbound =
   outbound). Under BUSL that lets the Licensor use contributed code only on BUSL terms; selling commercial licences
   to contributed code may need a contributor licence agreement or assignment. Today every commit has one author.
3. **Change Date wording.** The BUSL parameters give "four years from the date the Licensed Work is published" rather
   than a calendar date. The licence text accepts the fourth anniversary as an outer limit, but a per-version floating
   date is uncommon; confirm it is clear enough, or state a date per release.
4. **"Production use" boundary.** With no Additional Use Grant, any production use of `ee/` needs a commercial licence,
   including by a customer self-hosting the hub who only turns on SSO. The website says so; confirm the commercial
   licence terms (no template exists yet) and how `HUB_SSO_EVERY_PLAN` is described.
5. **Hosted-service terms vs licences.** The MIT licence governs the code; the [Terms of Service](TERMS_OF_SERVICE.md)
   govern use of the hosted hub. Make sure the Terms do not appear to restrict rights MIT grants to the code.
6. **Trademarks.** "Kirbege" is used as a product name; no trademark registration or policy exists. Third-party
   names (Stripe, Metronome, Orb, Lago, Chargebee) are used to describe compatibility only.
