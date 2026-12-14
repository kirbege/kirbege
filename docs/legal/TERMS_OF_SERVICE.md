# Kirbege Terms of Service

> **DRAFT, not in effect.** Written without a lawyer, as a starting point for counsel. Not legal advice, not reviewed
> or approved by an attorney, and not shown to customers yet. Bracketed items `[…]` are decisions to make. Provisions
> marked **(counsel)** are jurisdiction-dependent or need a lawyer's judgment before use.

Last updated: [date]

These terms are an agreement between **[Simply Technical, legal form and address]** ("**Kirbege**", "we") and the
business that accepts them ("**Customer**", "you"). They govern the hosted Kirbege hub, the Kirbege Stripe App,
and any service we perform for you, such as a migration check (together, the "**Service**"). By creating an
organization, connecting a billing provider, or signing an order that refers to these terms, you accept them on
behalf of the business you represent, and you confirm you have authority to do so.

The Kirbege **software** you run yourself (the CLI, the GitHub Action, the MCP server and self-hosted hub code) is
licensed to you under its open-source licence (MIT, or the Business Source License 1.1 for `apps/hub/src/ee/`), not
under these terms; see [LICENSING.md](LICENSING.md). Nothing here limits the rights those licences give you.

## 1. What Kirbege is, and is not

1.1 **A diagnostic tool.** Kirbege compares records you give it access to (your usage records, what your billing
provider counted and invoiced) and reports differences between them ("**Findings**"), with the evidence, a
confidence level and, where the data allows, an amount.

1.2 **What a Finding means.** A Finding describes a difference between records. "Confirmed" means the records
disagree and the amount follows from the billing provider's own data; "potential" means the Finding depends on a
provider rule or an assumption Kirbege cannot verify; "investigate" means a difference nothing explains, with no
amount claimed. **No Finding is a determination of what any person owes or is owed.** Contract terms, credits,
discounts, side agreements and pricing set outside your billing provider can change what is due, and Kirbege does
not see them.

1.3 **Not advice.** Kirbege does not provide accounting, audit, legal, tax or financial advice, and a Finding,
report, export or sign-off record is not an accounting statement, an audit opinion or evidence that revenue is
recognized or recoverable.

1.4 **Read-only.** The Service reads from billing providers and does not create, change, finalize, void or pay
invoices, charge or refund anyone, or change subscriptions. Files it prepares (for example a corrections pack or a
"charges to bill" export) are proposals for you to review; you decide whether and how to act on them, at your billing
provider, yourself.

## 2. Your responsibilities

2.1 **Verification and decisions.** You are responsible for checking Findings against the evidence and your
contracts before acting on them, and for every invoice, credit, refund, communication with your customers and
financial or accounting decision you make, whether or not it relies on the Service.

2.2 **Authorization to connect.** You may connect only billing provider accounts, and upload only data, that you are
authorized to give us access to. You are responsible for any notice to, or consent from, your own customers or users
that the law requires for us to process their data on your behalf.

2.3 **Credentials and accounts.** You keep your sign-in methods, API tokens and provider credentials secure, give
access only to people who need it, use the least-privileged credentials the Service accepts (read-only keys or the
Stripe App's read-only permissions), and tell us promptly at support@kirbege.com if you believe one is
compromised. You are responsible for activity under your accounts and tokens.

2.4 **Your data.** You are responsible for the accuracy and lawfulness of the data you provide, and for keeping your
own records; the Service is not a system of record or a backup.

2.5 **Acceptable use.** You will follow the [Acceptable Use Policy](ACCEPTABLE_USE_POLICY.md).

## 3. Your data

3.1 **Ownership.** As between us, you own the data you provide and the Findings derived from it ("**Customer
Data**"). You grant us a licence to host, process and display Customer Data only to provide, secure and support the
Service for you, and as the law requires.

3.2 **Privacy.** Our [Privacy Policy](PRIVACY_POLICY.md) describes how we handle personal information. Where we
process personal data on your behalf, the [Data Processing Agreement](DATA_PROCESSING_AGREEMENT.md) applies and forms
part of these terms.

3.3 **No other use.** We do not sell Customer Data, use it for advertising, or use it to train machine-learning
models. We may use aggregated, de-identified statistics about use of the Service (for example counts of runs) to
operate and improve it, provided they do not identify you, your customers or any person. **[Decide whether to keep
this sentence; remove it if no such statistics are collected.]**

3.4 **Export and deletion.** An organization owner can export or delete the organization's data at any time from
Settings; a person can delete their own account. Data is also deleted at the end of your retention period and after
termination as described in section 9 and the DPA, subject to backup expiry.

## 4. Third-party services

The Service depends on third parties you choose (your billing provider, Slack, your identity provider) and on our
subprocessors ([SUBPROCESSORS.md](SUBPROCESSORS.md)). We are not responsible for third-party services, their
availability, their data, changes to their APIs or their terms, and a change on their side can stop a feature from
working or change what Kirbege can detect. Your use of them is governed by your agreements with them. Kirbege
is not affiliated with, endorsed by or certified by Stripe, Metronome, Orb, Lago, Chargebee or any other provider
unless we say so in writing.

## 5. Availability, changes and support

5.1 We aim to keep the Service available and to fix problems promptly, but we do not promise uninterrupted or
error-free operation. **[No service level is offered. If one is sold later, put it in an order form with its own
remedies.]**

5.2 We may change the Service. If a change materially reduces a paid feature you use, we will tell you in advance
[30] days where we reasonably can, and you may terminate and receive a pro-rata refund of prepaid fees for the
affected period.

5.3 Hosted plans in early access may change more often and may be withdrawn with [30] days' notice; prepaid fees for
the remaining period are refunded.

## 6. Fees

6.1 Fees, plan limits and billing periods are those on your order or the pricing page when you subscribe. Fees are
not a share of anything Kirbege finds. Taxes are yours, other than taxes on our income.

6.2 **Early-access offer.** If the pricing page's offer applies to you ("if confirmed findings in your first three
months are less than you paid, the next month is free"), it is a fee credit only, measured by the confirmed amounts
the Service reported for your organization, whether or not you recovered them. It is not a representation that any
amount will be found or recovered. **(counsel: confirm wording and that it does not read as a guarantee.)**

6.3 **Renewal.** Subscriptions renew for the same period unless either party cancels before the renewal date from
Settings or by email. **(counsel: check automatic-renewal disclosure rules that may apply, for example New York
General Business Law § 527-a, and whether they reach business customers.)**

6.4 Late payment: we may suspend the Service after [14] days' written notice of an overdue invoice.

## 7. Intellectual property

We own the Service, our trademarks and everything we provide other than Customer Data and the open-source code
(which you may use under its licence). Feedback you choose to give us may be used freely, without obligation. You will
not use the hosted Service to build a competing hosted service by copying its non-open-source materials (for example
its proprietary content or a commercial licence's protected parts). **(counsel: keep this narrow so it does not
conflict with the MIT licence.)**

## 8. Confidentiality and security

Each party keeps the other's non-public information confidential and uses it only for this agreement, except
information that is public, already known, independently developed or required to be disclosed by law (with notice
where lawful). We maintain the security measures described in the [Security Overview](SECURITY_OVERVIEW.md) and the
DPA. No system is perfectly secure, and we do not promise that the Service is free of vulnerabilities.

## 9. Term, suspension and termination

9.1 These terms last while you use the Service.

9.2 You may stop at any time by deleting your organization; paid plans end at the end of the paid period unless the
order says otherwise.

9.3 We may suspend access immediately and without liability where reasonably necessary to prevent harm to the
Service, to other customers or to third parties (for example a compromised token, abusive use or a legal order), and
will tell you why and restore access when the reason is resolved. We may terminate for material breach not cured
within [30] days of notice, or with [60] days' notice for any reason (refunding prepaid fees for the remainder).

9.4 After termination we delete Customer Data within [30] days, except as the law requires us to keep it; you can
export it before then. Backups expire on their schedule (DPA).

9.5 Sections 1.2–1.4, 2.1, 3.3, 7, 8, 10–13 survive.

## 10. Disclaimers

**To the extent the law allows:** the Service is provided "as is" and "as available". We do not warrant that the
Service will detect every discrepancy, that Findings or amounts are complete or correct, that any amount is owed or
recoverable, or that using the Service will increase revenue, prevent loss, or make your billing accurate or
compliant with any law or standard. We disclaim implied warranties of merchantability, fitness for a particular
purpose, title and non-infringement. Some jurisdictions do not allow some of these disclaimers; where they do not,
they apply to the fullest extent permitted.

## 11. Limitation of liability

11.1 **Cap.** Each party's total liability arising out of or relating to these terms in any 12-month period is limited
to **the fees you paid us for the Service in the 12 months before the event giving rise to the claim** [or, for free
use, USD [100]]. **(counsel: proposed cap; confirm amount and whether data-protection and confidentiality breaches
need a separate, higher cap, which enterprise customers often ask for.)**

11.2 **Excluded damages.** Neither party is liable for indirect, incidental, special, consequential or punitive
damages, or for lost profits, lost revenue, unrecovered charges, overbilling or underbilling of your customers, or
lost or corrupted data, however caused, even if advised of the possibility.

11.3 **What is not limited.** Sections 11.1 and 11.2 do not limit liability for: your payment obligations; a party's
indemnity obligations **[decide whether indemnities sit inside or outside the cap]**; or anything that cannot be
limited or excluded under applicable law, such as (in many jurisdictions, including New York) liability for fraud,
gross negligence or wilful misconduct, or for death or personal injury caused by negligence. **(counsel: New York
courts generally do not enforce exculpatory clauses against gross negligence or intentional wrongdoing, e.g.
*Kalisch-Jarcho, Inc. v. City of New York*, 58 N.Y.2d 377 (1983); confirm current law and drafting.)**

11.4 These limits are part of the basis of the bargain and apply whatever the theory of liability.

## 12. Indemnification

12.1 **By you.** You will defend us against third-party claims arising from Customer Data you provided without the
right to do so, your use of the Service in breach of the Acceptable Use Policy, or actions you took toward your own
customers (including invoices, charges, credits and communications), and pay resulting damages and costs finally
awarded or agreed in settlement.

12.2 **By us.** We will defend you against third-party claims that the hosted Service, as we provide it, infringes
their intellectual property rights, and pay resulting damages and costs finally awarded or agreed in settlement. This
does not cover open-source code you run yourself (its licence governs), combinations with things we did not provide,
or modifications we did not make. If such a claim seems likely, we may modify the Service, get you the right to keep
using it, or end it and refund prepaid fees for the remainder.

12.3 **Process.** The party seeking defence notifies promptly, gives the other party control of the defence and
settlement (no settlement admitting fault of the protected party without consent), and reasonable cooperation.

## 13. General

13.1 **Governing law and courts.** These terms are governed by the laws of the State of New York, without regard to
its conflict-of-laws rules. Disputes go to the state or federal courts in [New York County], New York, and each party
consents to their jurisdiction. **(counsel: confirm; consider arbitration and a jury-trial waiver; mandatory local
law may apply to customers elsewhere, particularly outside the United States.)**

13.2 **Statutory rights.** Nothing in these terms excludes or limits rights that the law of your jurisdiction gives
you and that cannot be waived or limited by contract.

13.3 **Changes to these terms.** We will give [30] days' notice of material changes by email to organization owners.
Changes apply from your next renewal, or earlier if you accept them; if you object, you may terminate before they
apply and receive a pro-rata refund of prepaid fees.

13.4 Notices to us: support@kirbege.com [and postal address]. Notices to you: the organization owner's email.

13.5 Neither party may assign this agreement without consent, except to a successor of its whole business on notice.
Neither party is liable for delays caused by events beyond its reasonable control. If a provision is unenforceable,
the rest remains in effect, and the provision is enforced to the extent possible. Failure to enforce is not a waiver.
These terms (with any order form, the DPA and the policies they refer to) are the entire agreement on their subject;
an order form prevails over these terms where they conflict. The parties are independent contractors. **(counsel:
export controls and sanctions clause; publicity clause.)**
