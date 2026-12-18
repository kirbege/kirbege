# Instructions for AI coding agents (and people)

Kirbege reads customers' billing data to find discrepancies. It is **diagnostic**: it never changes anything at a
billing provider and never decides what a customer owes. Read
[docs/legal/DEVELOPMENT_SAFETY_RULES.md](docs/legal/DEVELOPMENT_SAFETY_RULES.md) before changing code; its rules are
mandatory. In short:

1. Never add code that creates, edits, finalizes, voids or pays an invoice, or charges, refunds or changes a
   subscription, at any billing provider.
2. Never add a write request to a billing provider. Live data is read-only. A test lists every file allowed to send a
   non-GET request; do not add to it without the owner's written approval.
3. Never store a credential in plaintext, return it, or log it. Encrypt with `apps/hub/src/secrets.ts`; log error text
   only through `errorText()`.
4. Read and write an organization's data only through `db.tenant()`. Add every new route to the cross-tenant matrix in
   `apps/hub/test/legal-safeguards.test.ts`.
5. Keep confirmed, potential and investigate findings apart. Never call an inferred amount a confirmed loss. Never
   write "guarantee", "100%", "detects every", "compliant" or "certified" about the product.
6. New customer or personal data: document it in `docs/legal/DATA_INVENTORY.md`, give it a retention rule, and make
   organization and account deletion reach it.
7. New external service receiving customer data: stop and ask. It needs a privacy and security review and an entry in
   `docs/legal/SUBPROCESSORS.md`.
8. Keep the hub local by default: it listens on 127.0.0.1, compose publishes on 127.0.0.1, and anything wider needs
   `HUB_REMOTE_ACCESS=1` with https. Never call `serve()` without a hostname or publish a port without a host address.
9. Log through the JSON logger only. To log a new structured field, add its name to `FIELD_KINDS` in
   `apps/hub/src/log.ts` with the narrowest kind; never log request or response bodies, headers or credentials.
10. A new route that exports data, starts a scan, or changes settings or an account must fall under `classifyRequest`
    (`apps/hub/src/app.ts`) so it is rate limited; API routes authenticate with `tokenAuth`. Never turn a limit off.
11. A new reference to `users(id)` needs `on delete cascade` or `on delete set null` and a row in
    `docs/security/ACCOUNT_DELETION_MATRIX.md`.
12. Do not change `LICENSE`, `apps/hub/src/ee/LICENSE`, what lives in `apps/hub/src/ee/`, or any legal document in
   `docs/legal/` without the owner's explicit instruction. Do not edit a test's allowlist or pinned hash to make a
   failing safety check pass; report the failure instead.

Checks before handing work back: `npm run typecheck`, `npm run lint`, `npm test`. Schema or backup changes: also the
backup drill (`apps/hub/test/backup-restore.test.ts` with `HUB_TEST_DATABASE_URL` and `BACKUP_DRILL=1`). Changes to what
the CLI sends to a provider or the hub, or to the hub's routes: also `npm run test:integration` (needs Docker, about a
minute); `npm test` does not run it.

Repository conventions (what is public, how pull requests are taken in) are in `CONTRIBUTING.md`.
