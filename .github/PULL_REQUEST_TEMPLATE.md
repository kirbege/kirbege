**What this changes, and why**

**How it was checked**
- [ ] `npm run typecheck`, `npm run lint` and `npm test` pass
- [ ] A test fails without this change
- [ ] If `packages/github-action/src` changed: `npm run build` was run and `dist/` is committed

**Safety review** ([docs/legal/DEVELOPMENT_SAFETY_RULES.md](../docs/legal/DEVELOPMENT_SAFETY_RULES.md)). Answer each; "no" needs no explanation.

- Financial impact: does this send any request to a billing provider other than a read, or change what counts as
  *confirmed*, how an amount is worked out, or what a report, export or page says a customer owes? (rules 1, 2, 3, 7)
- Security: does it touch credentials, sign-in, sessions, tokens, encryption, logging of errors, or a query that
  crosses organizations (`db.system`)? Is every new route in the cross-tenant test matrix? (rules 4, 5, 6)
- Privacy: does it collect, store, keep longer or send anywhere new any customer or personal data? Are
  `docs/legal/DATA_INVENTORY.md`, `SUBPROCESSORS.md`, retention and deletion updated? (rules 9, 10, 11)
- Claims: does it add wording about accuracy, detection, security, compliance or a provider relationship? (rules 7, 8)
- Licensing: does it change a licence, move code into or out of `apps/hub/src/ee/`, or add a dependency whose licence
  is not MIT, ISC, BSD or Apache-2.0? (rule 13)
- Legal documents: does it change a document in `docs/legal/` or the website's privacy, trust or pricing page? Say why,
  and whether counsel reviewed it. (rule 12)

Pull requests are applied in the maintainers' repository and reach GitHub with the next publish (CONTRIBUTING.md).
