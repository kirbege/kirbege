# Kirbege Privacy Policy (full version)

> **DRAFT for counsel.** Not legal advice and not reviewed by an attorney. The live, shorter policy is the website's
> `/privacy/` page (`apps/website/privacy/index.html`); this version adds the legal detail. Keep the two consistent,
> and both consistent with [DATA_INVENTORY.md](DATA_INVENTORY.md). Bracketed items `[…]` are to be completed.

Last updated: [date]

## Who we are

The hosted Kirbege hub, the Kirbege Stripe App and kirbege.com are operated by **[Simply Technical, legal
form, address]** ("we"). Contact: support@kirbege.com.

**Self-run Kirbege is outside this policy.** If you run the CLI, GitHub Action, MCP server or a hub you host,
your data stays on your systems and we receive none of it.

## Our role

- For **people who use the hub** (account, sign-in and security data) and **website visitors**, we decide how the data
  is used: we are the controller (or "business").
- For **report data your organization uploads or the hosted scan produces** (your customers' IDs, usage, amounts,
  evidence), we process it on your organization's instructions: your organization is the controller and we are its
  processor (or "service provider"). The [Data Processing Agreement](DATA_PROCESSING_AGREEMENT.md) governs that
  processing. Requests about that data are best sent to the organization; we will pass on any we receive.

Roles depend on the activity, and some cases are not clear-cut (for example alert emails, which carry report data to
an address we also use for sign-in). **(counsel: confirm role analysis.)**

## What we collect, and why

| Category | Examples | Purpose | Legal basis (where GDPR or UK GDPR applies) |
|---|---|---|---|
| Account | Email, organizations, role, alert preferences | Provide the hub, sign-in, alerts | Contract |
| Sign-in security | Session times and method, browser description, hashed device id, passkey public keys, linked identity ids, security history | Keep accounts secure, show your sessions, warn about new devices | Legitimate interests (security); contract |
| Abuse prevention | Hashed email and IP address per sign-in attempt; hashed account, project or IP address per request counted against a limit; deleted within about two days | Rate-limit sign-in and requests | Legitimate interests (security) |
| Report data (as processor) | Your customers' IDs and names if included, amounts, evidence lines, evidence packs if uploaded, comments, failed-run messages | Provide the Service to your organization | Your organization's instructions |
| Hosted scan credential | Stripe refresh token or test key, encrypted | Read your Stripe account as you authorized | Contract |
| Website early access | Email, interest | Reply to your request | Consent / legitimate interests |
| Support | What you send us | Answer you | Legitimate interests; contract |

We do not collect payment card numbers, bank details, passwords or government identifiers. We do not use cookies for
analytics or advertising; the hub's three cookies are needed for sign-in (session, device identifier, a ten-minute
sign-in state).

## Sharing

We share data only with the subprocessors listed in [SUBPROCESSORS.md](SUBPROCESSORS.md), for the purposes listed
there; with your organization's chosen integrations (Slack, Stripe, your identity provider) as you direct; with
professional advisers under confidentiality; where the law requires (for example a valid court order, after checking
it and, where lawful, telling you); and with a successor in a merger or acquisition, under this policy. We do not sell
personal information or share it for cross-context behavioural advertising.

## International transfers

The hub and its database run in the United States. Personal data from the EEA, UK or Switzerland is transferred there
under [the mechanism to be chosen: Standard Contractual Clauses in the DPA, or the EU-US Data Privacy Framework if we
self-certify]. **(counsel: choose and implement; no transfer mechanism is in place yet.)**

## Retention

As in [DATA_INVENTORY.md](DATA_INVENTORY.md): report data for your organization's retention setting (30 days to 10
years, default 400 days); account data until you delete your account; security history 400 days; sign-in links 15
minutes (deleted within a day after); rate-limit hashes up to about two days; after an organization is deleted, its
data at once; database backups until the hosting provider's restore window passes [state the window for the plan in
use]. When you delete your account, your email, sign-in data and security history are deleted at once; the
organizations you belonged to keep their records of the work (statuses, notes, sign-offs, and your comments unless
you choose to remove their text) without your name, and their audit logs keep your account's random id
(`docs/security/ACCOUNT_DELETION_MATRIX.md`). Deletion does not reach backups until they expire.

## Security

Row-level security separates organizations in the database; credentials are encrypted with AES-256-GCM under a key
held outside the database; sign-in links, sessions and API tokens are stored as hashes; secrets are kept out of logs.
Details: [SECURITY_OVERVIEW.md](SECURITY_OVERVIEW.md). No system is perfectly secure.

## Your rights

Depending on where you live, you may have rights to access, correct, delete, export or restrict use of your personal
information, to object to processing, to withdraw consent, and to complain to a data protection authority. In the hub
you can export an organization's data (owners), delete an organization (owners), transfer an organization's ownership
(owners), delete your own account (Account → Delete your account, optionally removing the text of your comments), and
have an admin remove the text of a comment that holds personal information. For anything else write to support@kirbege.com; we will verify the request,
answer within the time the applicable law sets (we aim for 30 days), and will not discriminate against you for using
your rights.

**California residents:** the categories above are the categories collected in the last 12 months; we do not sell
or share personal information as those terms are defined in the CCPA. Whether the CCPA applies to us depends on
thresholds we may not meet. **(counsel)**

## Children

The Service is for businesses and is not directed to children under 16. We do not knowingly collect their data.

## Changes

We will email organization owners before a change that affects what we collect or who receives it takes effect, and
update the date above.
