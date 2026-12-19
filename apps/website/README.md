# Kirbege website

Static marketing site and the in-browser reconciliation demo (`/try/`), built with Vite.

```bash
npm run site          # dev server at http://127.0.0.1:5173 (from the repo root)
npm run site:build    # static output in apps/website/dist/
```

| Page | Path |
|---|---|
| Home | `/` |
| Docs: start page, then one page per task | `/docs/`, `/docs/reconcile/`, `/docs/cli/`, … |
| Guide: duplicate usage events | `/guides/duplicate-usage-events/` |

`/try/` imports the engine from workspace sources, so it always matches the CLI.

**Navigation inside pages** is filled in at build time by `src/page-nav.ts`, so it cannot drift from the headings:
`<!-- on-this-page -->` becomes a list of the page's `<h2 id>` sections, `<!-- docs-nav -->` the documentation's page
list (add a new docs page to `DOCS_PAGES` there and to `src/pages.ts`), and `<!-- docs-pager -->` the previous and
next page. The documentation was one page until December 2026; `src/docs-moved.ts` sends links to its old
`/docs/#section` anchors to the page each section moved to.

**AI prompts** are written once in `src/ai-prompts.ts` and filled into the pages at build time, like the navigation:
`<!-- ai-prompt: scan -->` becomes that prompt's name and Copy button, and `/guides/ai-prompts/` shows them all with
their text and the rules they carry. A guide never shows a prompt's text: an agent sent to the guide by one prompt
would read another's instructions there. A prompt names a task and sends the agent to the page that describes it; it does not repeat
the page. `test/ai-prompts.test.ts` checks that every address in a prompt is a page and section of the site, that
every command and flag is one the CLI has, and that each prompt is on a page. With `SITE_URL`, the build also writes
`/llms.txt`: every page with its description, for an agent.

**Early-access requests:** the pricing page's form posts to `/api/early-access`, the site's own Worker (`worker/index.ts`, run only for `/api/*`). The Worker sends each request to support@kirbege.com as an email through Resend, with the visitor as the reply address, and stores nothing. It needs one secret, set once: `npx wrangler secret put RESEND_API_KEY` (a Resend key with sending access only), and the sender in `wrangler.jsonc` (`EARLY_ACCESS_FROM`) must be at a domain verified in Resend. Until the secret is set, and in local development where the Worker does not run, the form stays hidden and the page asks for an email to support@kirbege.com instead (the `data-signup-fallback` block beside the form). `test/early-access.test.ts` covers the route. Another form can post elsewhere with a `data-endpoint` attribute or `VITE_SIGNUP_ENDPOINT` at build time, to a service that accepts `{"email","source"}` JSON POSTs.

**Search and social metadata:** `src/seo.ts` adds a canonical URL, Open Graph and Twitter cards, structured data
(JSON-LD), `sitemap.xml`, `robots.txt` and Cloudflare's `_headers` to every page in `src/pages.ts`. Each page's own
`<title>` and meta description are the source. Build with `SITE_URL=https://your.domain npm run site:build`.
- **Without `SITE_URL`** (local and preview builds): every page is `noindex`, in a meta tag and an `X-Robots-Tag`
  header, with no canonical URLs, social cards, structured data or sitemap, so a preview never competes with the site.
- **With `SITE_URL` on your own domain:** Cloudflare's own addresses answer `X-Robots-Tag: noindex`, so only your
  domain is indexed: `*.workers.dev` (the Worker's address and every preview's) and `*.pages.dev`. With `SITE_URL` on
  a `workers.dev` or `pages.dev` address itself, that platform's addresses are not blocked.
- **Sitemap dates** come from each page's last git commit (`lastmod`). In a shallow clone they are left out rather
  than all set to the build day.
- **`404.html`** is served by Cloudflare Pages, with status 404, for every address without a file. Without it,
  Pages would answer unknown addresses with the home page and status 200, which search engines treat as a soft 404. It
  is `noindex` and not in the sitemap.
- **Placeholders:** a production build warns while any page still has a `data-placeholder`. None do now.

`test/seo.test.ts` checks every page has its own title (at most 65 characters) and description (70 to 160), one
`h1`, and no broken internal links, and checks the noindex and header rules above. A new page goes in `src/pages.ts`.

**Social image:** `public/og.png` is rendered from `og/card.html`: `CHROME=/path/to/chromium npm run og -w @kirbege/website`.

`dist/` deploys to any static host (Cloudflare Pages, Netlify, GitHub Pages, S3).

## Deploy: Cloudflare Workers

The GitLab repository is connected to the Cloudflare Worker `kirbege` (Workers Builds), which deploys every push
to `main`. No tokens are kept in GitLab. Cloudflare runs `npx wrangler deploy` at the repository root, which reads
`wrangler.jsonc`: it runs `npm run site:build`, then serves `apps/website/dist` as static assets (with `_headers` and
the 404 page). Settings in Cloudflare:

| Setting | Value |
|---|---|
| Build command | empty (`wrangler.jsonc` builds the site) |
| Deploy command | `npx wrangler deploy` |
| Root directory | the repository root (empty) |
| Build variable `SITE_URL` | optional: `wrangler.jsonc` defaults it to `https://kirbege.com`. Set it only to build for another address |

Node comes from `.node-version` (22).

## Go live in search

Once, when the site moves to its own domain:

1. **Custom domain:** Cloudflare Pages → `kirbege` → Custom domains: add `<your domain>` and `www.<your domain>`.
   Redirect `www` to the bare domain (or the reverse) with a Cloudflare redirect rule, so there is one address.
2. **`SITE_URL`:** set the production `SITE_URL` to `https://<your domain>` and redeploy. Check the live site:
   `curl -s https://<your domain>/robots.txt` names the sitemap, a page's source has
   `<link rel="canonical" href="https://<your domain>/…">`, and `curl -sI https://kirbege.<subdomain>.workers.dev/` shows
   `x-robots-tag: noindex`.
3. **Google Search Console:** add a **Domain** property for `<your domain>` and verify it with the DNS TXT record
   Google gives (in Cloudflare DNS). Then Sitemaps → submit `https://<your domain>/sitemap.xml`, and use URL inspection →
   Request indexing for the home page and `/guides/usage-based-billing-reconciliation/`.
4. **Bing Webmaster Tools:** sign in and import the site from Search Console. This also covers DuckDuckGo and Yahoo,
   which use Bing's index.
5. **A week later:** Search Console → Pages shows what was indexed and why anything was not. "Crawled, currently not
   indexed" on a few guides is normal for a new domain. Links from elsewhere (the GitLab README, the npm package page,
   posts) are what move it.
6. **Fill in the placeholders** on `/privacy/` and `/support/` first (the build warns while they remain): those pages
   are indexed as they are.
