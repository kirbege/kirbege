# Account deletion matrix

What happens to each record that names or identifies a person when they delete their account (Account → Delete
your account; `deleteAccount` in `apps/hub/src/account.ts`). Organization deletion (`deleteOrganization` in
`apps/hub/src/orgs.ts`) is separate: it removes everything the organization owns, the audit log included.

`apps/hub/test/account-deletion.test.ts` checks this table against the database: every foreign key to `users(id)`
must be listed with the rule the database applies (`deleted` = `on delete cascade`, `cleared` = `on delete set
null`), and after a deletion the person's email address must be in no table and their id only in `audit_log`. A new
table or column that references a user fails that test until it is added here.

## How deletion runs

- One database transaction. It locks the user row and every organization the person belongs to, refuses if they own
  one (`SoleOwnerError`), writes `member.account_deleted` to each of those organizations' audit logs, optionally
  removes the text of their comments, deletes sign-in links addressed to their email, then deletes the user row; the
  database cascades or clears every reference. Any failure rolls all of it back (tested).
- Needs a session confirmed in the last 10 minutes and the email address typed out.
- Every session row goes with the user row, so every browser signed in as them is signed out at once (tested with
  two sessions).
- An owner cannot delete their account. Ownership is transferred first (Settings → Members → Ownership; `transferOwnership`,
  which locks the organization so it cannot cross the new owner deleting their own account) or the organization is
  deleted. The database allows one owner per organization (migration 037, `memberships_one_owner`).

## Matrix

| Record | On account deletion | Why, and how long what stays is kept |
|---|---|---|
| `users.email` | deleted | The account itself. |
| `memberships.user_id` | deleted | They leave every organization. With each membership go that organization's approvals of their passkeys and their requests for one (`passkey_approvals`, `passkey_requests`), as when a member is removed. |
| `sessions.user_id` | deleted | Every session ends. Also holds the browser's user agent. |
| `passkeys.user_id` | deleted | Public keys only; the private key never left their device. |
| `user_identities.user_id` | deleted | Linked Google, Microsoft and single sign-on accounts, with the email the provider gave. |
| `user_identities.email` | deleted | (With the row.) |
| `known_devices.user_id` | deleted | Hashed device cookies. |
| `security_events.user_id` | deleted | Their own sign-in history (otherwise purged after 400 days). |
| `auth_flows.user_id` | deleted | Sign-ins and passkey registrations in progress (otherwise purged after 10 minutes). |
| `stripe_oauth_states.user_id` | deleted | "Connect Stripe" started and not finished (otherwise purged once expired). |
| `notification_outbox.user_id` | deleted | Alerts and invitations still waiting to be emailed to them (otherwise deleted on delivery, or after 24 hours). |
| `login_tokens.email` | deleted | Sign-in and confirmation links still addressed to them, deleted by email (no foreign key). Otherwise purged daily once expired. |
| `discrepancies.status_by` | cleared | The finding keeps its status and note: they are the organization's record of a billing decision. |
| `discrepancies.assignee_id` | cleared | The finding becomes unassigned. |
| `discrepancies.pending_by` | cleared | A proposed decision stays proposed, without its proposer. |
| `discrepancies.approved_by` | cleared | An approved decision stays approved, without its approver. |
| `period_signoffs.signed_by` | cleared | A period sign-off is a financial control record: kept with its note and snapshot, without the person. |
| `usage_anomalies.reviewed_by` | cleared | The review and its note stay. |
| `finding_comments.user_id` | cleared | Shown as "A former member". |
| `finding_comments.body` | kept, or removed on request | Kept by default (the organization's working notes). The person can tick "Also remove the text of my comments": each becomes "[Comment removed: its author deleted their account.]". |
| `finding_comments.redacted_by` | cleared | Who removed a comment's text. |
| `api_tokens.created_by` | cleared | Project tokens belong to the organization and keep working (its CI uploads with them). An admin revokes them in Settings if wanted. |
| `notification_channels.created_by` | cleared | Slack channels belong to the organization. |
| `ci_trust_rules.created_by` | cleared | CI trust rules belong to the organization and keep letting its CI upload. An admin removes them in Settings if wanted. |
| `audit_log.actor_id` | kept (random id only) | The audit log is append-only and hash-chained; changing an entry breaks the chain. Entries keep the account's random id, which no longer resolves to an email once the user row is gone. Kept as long as the organization exists; deleted with it. Entries hold ids and settings, never emails (`audit()` callers pass ids). |
| `audit_log.target` | kept (random id only) | As above (for example `member.added` names the member by id). |
| `rate_limit_hits.key_hash` | kept until purged | SHA-256 of `email:<address>` and `email-day:<address>` (sign-in links), `confirm-email:<address>` (links to confirm it is you), `invite-email:<address>` (invitations to them) and `invite:<user id>` (invitations they sent): hashes, not reversible without guessing the address. Purged daily once older than the longest configured limit window, at least 24 hours (with the default limits, 24 hours). |
| `rate_limit_counters.key_hash` | kept until purged | SHA-256 of `<limit>:user:<id>`. Purged after two of the longest windows (48 hours by default). |

## Outside the database

| Where | What happens | Notes |
|---|---|---|
| Database backups | Not changed. Backups taken before the deletion hold the account until they expire. | Retention is the operator's backup schedule (`docs/security/BACKUP_AND_RECOVERY.md`). The account page says so. |
| Email provider (Resend, when configured) | Not changed by the hub. | Emails already sent: the provider's own retention (`docs/legal/SUBPROCESSORS.md`). |
| Request logs | Hold no email address (`apps/hub/src/log.ts` sanitizes every field). The deletion itself is logged with the account's random id (`account deleted`, `user`), so it can be applied again after a restore from an older backup (`BACKUP_AND_RECOVERY.md`). | Kept as long as the host keeps its logs. |
| Organization exports already downloaded | Not reachable. | The owner's copy. |
| Directory sync (WorkOS) | The person may be provisioned again if the identity provider still lists them. | The organization removes them from its directory. |

## Personal information in what stays

- Comments: an admin can remove a comment's text (the finding's page, "Remove text"); the comment stays, marked, and
  the audit log records who removed it (`comment.redacted`), not the text. Tested.
- Status notes, sign-off notes and review notes: kept as financial workflow records. An admin can replace a status
  note by changing the finding's status with a new note; sign-off and review notes cannot be edited in the hub. For
  personal information included by mistake in those, the operator edits the row directly (the procedure is in
  `docs/security/BACKUP_AND_RECOVERY.md`, "Removing personal information from a retained record"). This is a manual
  step.
- Customer names and ids in findings and evidence packs are the organization's customer data, not the deleted
  person's: they follow the organization's retention setting.
