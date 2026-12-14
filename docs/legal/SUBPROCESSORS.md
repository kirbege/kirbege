# Subprocessors

Third parties that process customer data for the **hosted** Kirbege hub and website. Self-run Kirbege (CLI,
GitHub Action, MCP server, a hub you host) sends nothing to Kirbege's operator, so none of these process your data
on our behalf in that case (your own CI, hosting and billing provider are your choice).

Last reviewed: December 2026. Changes are announced as the [data processing agreement](DATA_PROCESSING_AGREEMENT.md)
says. Locations marked *to confirm* have not been verified against the vendor's current documentation and contract.

| Subprocessor | Purpose | Data it receives | Location | When |
|---|---|---|---|---|
| Render Services, Inc. | Runs the hub's application containers; keeps platform logs | Everything the hub processes passes through it; hub logs (request ids, routes, statuses, redacted errors); the platform's own access logs (may include IP addresses) | United States (Virginia region, `render.yaml`) | Always |
| Neon, Inc. | Managed Postgres: the hub's database and its point-in-time restore history | Everything the hub stores (see [DATA_INVENTORY.md](DATA_INVENTORY.md)); credentials only as ciphertext | United States (AWS US East, N. Virginia, per `docs/deploy.md`; *to confirm for each deployment*) | Always |
| Resend, Inc. | Sends email | Recipient email address; sign-in links; alert and digest contents (customer IDs, amounts, finding titles). From the website's early-access form: the email address entered and the interest chosen, sent as an email to our support mailbox | *To confirm* | Always for the hub; for the website, only when someone submits the early-access form |
| Cloudflare, Inc. | Serves the website (static pages) and runs its early-access form, which passes each request to Resend and stores nothing | Visitors' requests to the website (IP address, user agent) as part of serving them; the email address and interest in an early-access request, in transit | Global network | Website visits |
| Stripe, Inc. | The hosted Stripe scan reads the customer's own Stripe account through the Kirbege Stripe App | OAuth exchange; read requests | Stripe's infrastructure | Only if the customer connects Stripe |
| Google LLC | "Continue with Google" sign-in | OpenID Connect requests; Google returns the person's identifier and email | Google's infrastructure | Only if a person uses it |
| Microsoft Corporation | "Continue with Microsoft" sign-in | As for Google | Microsoft's infrastructure | Only if a person uses it |
| WorkOS, Inc. | Single sign-on and directory sync | SSO requests; directory events (people's names, emails, group membership) for the customer's directory | *To confirm* | Only for organizations that turn on single sign-on |
| Slack Technologies, LLC | Delivers alerts | Alert text (customer IDs, amounts) | Slack's infrastructure | Only to a webhook an admin adds |

Notes:
- Stripe, Google, Microsoft and Slack act on the customer's or person's own account with them; whether each is a
  subprocessor of Kirbege or an independent provider chosen by the customer is a question for counsel. They are
  listed so the data flow is visible.
- Before adding a service here, complete the review in [DEVELOPMENT_SAFETY_RULES.md](DEVELOPMENT_SAFETY_RULES.md)
  rule 10, check the vendor's DPA and transfer mechanism, and update the privacy policy.
