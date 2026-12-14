# Data Processing Agreement (template)

> **TEMPLATE for counsel.** Not legal advice, not reviewed by an attorney. Supersedes an earlier, internal DPA
> draft. Items `[…]` are to be completed per customer or by counsel. Structure follows
> GDPR Article 28(3); US state privacy laws (for example CCPA "service provider" terms) are addressed in section 13.

This DPA is between the customer named in the order or who accepted the Terms ("**Customer**") and **[Simply
Technical, legal form, address]** ("**Kirbege**"), and forms part of the Kirbege Terms of Service (the
"**Agreement**"). It applies only to the hosted Kirbege hub and Stripe App. Self-run Kirbege processes nothing
on Kirbege's behalf, and this DPA does not apply to it.

## 1. Roles

1.1 For **Customer Personal Data** (personal data in reports, evidence packs, comments and alerts that Customer
uploads or the hosted scan produces, and directory data Customer syncs), Customer is the controller (or acts for its
own controller) and Kirbege is a processor.

1.2 For **account data** (Customer's users' emails, sign-in and security data), Kirbege decides the purposes for
security and service operation and is an independent controller under its Privacy Policy. The parties' roles depend
on the actual processing and will be re-assessed if the Service changes. **(counsel)**

## 2. Instructions

Kirbege processes Customer Personal Data only on Customer's documented instructions, which are: the Agreement;
this DPA; and Customer's configuration and use of the Service (uploads, connections, retention, exports, deletion).
Kirbege will tell Customer if it believes an instruction infringes data protection law, unless prohibited.

## 3. Details of processing (Annex 1)

| | |
|---|---|
| Subject matter | Hosting, displaying, alerting on and deleting billing reconciliation findings |
| Duration | The Agreement's term, plus the deletion period in section 10 |
| Nature and purpose | Storing reports; reading Customer's Stripe account read-only if Customer connects it; sending alerts; authenticating users; directory sync if enabled |
| Data subjects | Customer's users; Customer's own customers where they are individuals; people in Customer's directory if directory sync is enabled |
| Categories | Customer IDs and display names as included in reports; usage quantities, amounts, invoice and meter IDs; usage events in evidence packs (only if Customer uploads them); comments; directory names and emails (if enabled) |
| Special categories | None intended. Customer will not upload special-category data or payment card data. |
| Frequency | Continuous while the Service is used |

## 4. Confidentiality

Kirbege ensures that people authorized to process Customer Personal Data are bound by confidentiality.

## 5. Security (Annex 2)

Kirbege implements the measures in [SECURITY_OVERVIEW.md](SECURITY_OVERVIEW.md), including: database row-level
security per organization; AES-256-GCM encryption of stored credentials with keys held outside the database;
hashing of sessions, sign-in links and API tokens; TLS in transit; least-privilege, read-only access to billing
providers; redaction of secrets from logs; access controls with roles, recent-confirmation for sensitive actions,
optional passkey or single sign-on policies; an append-only, hash-chained audit log; dependency, secret and container
scanning. Kirbege may update the measures provided it does not lower the overall level of protection.

## 6. Subprocessors

6.1 Customer gives general authorization for the subprocessors in [SUBPROCESSORS.md](SUBPROCESSORS.md).

6.2 Kirbege will notify Customer of a new or replacement subprocessor at least [30] days before it processes
Customer Personal Data (by email to organization owners, or a notice mechanism Customer subscribes to). Customer may
object on reasonable data protection grounds within that period; the parties will discuss in good faith, and if not
resolved Customer may terminate the affected Service and receive a refund of prepaid fees for it.

6.3 Kirbege imposes data protection obligations on each subprocessor no less protective than this DPA, and
remains responsible for them as the law requires.

## 7. Data subject requests

Kirbege will, taking into account the nature of the processing, assist Customer with appropriate measures to
answer requests from data subjects. Self-service tools: export and deletion of an organization, deletion of a user's
own account, retention settings. Kirbege will forward requests it receives about Customer Personal Data and not
answer them itself unless Customer instructs.

## 8. Personal data breaches

8.1 Kirbege will notify Customer **without undue delay** after becoming aware of a personal data breach affecting
Customer Personal Data, with the information then available, and supplement it as it learns more: the nature of the
breach, categories and approximate numbers affected, likely consequences, and measures taken or proposed.

8.2 **[Optional, counsel: a fixed outer limit such as 72 hours, or "and in any case in time for Customer to meet its
own legal deadlines". Do not promise a deadline Kirbege cannot meet, and check it against laws that set their own,
such as New York General Business Law § 899-aa for data Kirbege maintains on Customer's behalf.]**

8.3 Notification is not an acknowledgement of fault.

## 9. Assistance

Kirbege will provide reasonable assistance with Customer's data protection impact assessments and prior
consultations, to the extent they concern the Service and the information is not otherwise available to Customer.

## 10. Return and deletion

At the end of the Agreement, Customer may export its data (Settings → Export), and Kirbege deletes Customer
Personal Data within [30] days, unless the law requires keeping it. Data in database backups is deleted as the backup
retention window expires ([state window]), and is protected as in section 5 until then.

## 11. Audits

Kirbege will make available information reasonably necessary to demonstrate compliance with this DPA: this DPA,
the Security Overview, the source code of the hub (public), and answers to a reasonable security questionnaire once a
year. Kirbege has no third-party certification or audit report (for example SOC 2) at present. If the law or a
supervisory authority requires an on-site audit, the parties will agree scope, timing (at least [30] days' notice),
confidentiality and cost in advance.

## 12. International transfers

Customer Personal Data is processed in the United States. For transfers subject to the GDPR, UK GDPR or Swiss law,
the parties incorporate **[EU Standard Contractual Clauses (Commission Implementing Decision (EU) 2021/914), Module
Two or Three as applicable, with the UK Addendum and Swiss amendments]** with the details in Annex 1. **(counsel:
complete; or rely on Data Privacy Framework certification if obtained.)**

## 13. US state privacy laws

Where a US state privacy law applies (for example the CCPA), Kirbege acts as Customer's service provider or
processor and: will not sell or share Customer Personal Data; will not retain, use or disclose it outside the direct
business relationship or for any purpose other than the business purposes in this DPA; will not combine it with
personal information from other sources except as those laws permit; will comply with those laws and notify Customer
if it can no longer do so; and permits Customer to take reasonable steps to stop and remediate unauthorized use.
**(counsel: check each state statute that applies.)**

## 14. Liability and order of precedence

Liability under this DPA is subject to the Agreement's limitation of liability, except as the law requires
otherwise. If this DPA conflicts with the Agreement on data protection, this DPA prevails; the Standard Contractual
Clauses, if incorporated, prevail over both.
