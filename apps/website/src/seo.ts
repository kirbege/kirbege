// Search and social metadata for every page, added at build time (and in the dev server).
//
// Each page's own <title> and meta description stay the single source; this plugin adds what follows from them:
// a canonical URL, Open Graph and Twitter cards, structured data (JSON-LD), and the sitemap and robots.txt.
// Absolute URLs need the site's address: set SITE_URL when building (for example https://kirbege.com). Without
// it, the tags that need an absolute URL and the sitemap are left out, and the build says so.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';

export const SITE_NAME = 'Kirbege';
const TITLE_SUFFIX = / · Kirbege$/;
export const OG_IMAGE = '/og.png';
/** The public source repository. */
export const REPOSITORY = 'https://github.com/Kirbege/kirbege';

export interface PageInfo {
  /** URL path, with a trailing slash: "/", "/guides/quick-start-stripe/". */
  path: string;
  title: string;
  description: string;
  /** Last change, YYYY-MM-DD; empty when unknown (the sitemap then leaves lastmod out rather than guess). */
  modified: string;
}

const unescapeHtml = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
// JSON inside <script>: never let a "<" close the tag.
const jsonLd = (data: unknown) => `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;

export function readPage(html: string, path: string, modified: string): PageInfo {
  const title = unescapeHtml(html.match(/<title>([^<]*)<\/title>/)?.[1] ?? '');
  const description = unescapeHtml(html.match(/<meta name="description" content="([^"]*)">/)?.[1] ?? '');
  return { path, title, description, modified };
}

/** "/guides/x/index.html" or "/guides/x/" → "/guides/x/". */
export function pagePath(p: string): string {
  const s = p.replace(/index\.html$/, '').replace(/\?.*$/, '');
  return s.endsWith('/') ? s : `${s}/`;
}

/** The page's name without the site suffix: for breadcrumbs and social cards. */
const shortTitle = (t: string) => t.replace(TITLE_SUFFIX, '');

const SECTIONS: Record<string, string> = { guides: 'Guides' };

export function structuredData(page: PageInfo, site: string): unknown[] {
  const url = `${site}${page.path}`;
  const org = { '@type': 'Organization', '@id': `${site}/#org`, name: SITE_NAME, url: `${site}/`, logo: `${site}/favicon.svg`, sameAs: [REPOSITORY] };
  if (page.path === '/') {
    return [
      { '@context': 'https://schema.org', ...org },
      { '@context': 'https://schema.org', '@type': 'WebSite', '@id': `${site}/#site`, name: SITE_NAME, url: `${site}/`, publisher: { '@id': `${site}/#org` } },
      {
        '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: SITE_NAME, url: `${site}/`,
        applicationCategory: 'BusinessApplication', applicationSubCategory: 'Billing reconciliation', operatingSystem: 'Linux, macOS, Windows (Node.js 22+)',
        description: page.description, license: 'https://opensource.org/licenses/MIT', isAccessibleForFree: true, sameAs: [REPOSITORY],
        // Only the plan that exists today: the open-source CLI. Paid plans are not live, so they are not offered here.
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD', description: 'Open source, self-hosted' },
        publisher: { '@id': `${site}/#org` },
      },
    ];
  }
  const segments = page.path.split('/').filter(Boolean);
  const crumbs = [{ name: SITE_NAME, url: `${site}/` }];
  if (segments.length > 1 && SECTIONS[segments[0]!]) crumbs.push({ name: SECTIONS[segments[0]!]!, url: `${site}/${segments[0]}/` });
  crumbs.push({ name: shortTitle(page.title), url });
  const dated = page.modified ? { dateModified: page.modified } : {};
  const out: unknown[] = [{
    '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: crumbs.map((c, i) => ({ '@type': 'ListItem', position: i + 1, name: c.name, item: c.url })),
  }];
  const article = segments[0] === 'guides' && segments.length > 1;
  out.push({
    '@context': 'https://schema.org', '@type': article ? 'TechArticle' : 'WebPage',
    [article ? 'headline' : 'name']: shortTitle(page.title), description: page.description, url, ...dated,
    inLanguage: 'en', publisher: { '@id': `${site}/#org` }, isPartOf: { '@type': 'WebSite', '@id': `${site}/#site` },
  });
  return out;
}

/** Pages that ask not to be indexed (the 404 page) get no canonical URL, social cards or structured data. */
export const isNoindex = (html: string) => /<meta name="robots" content="[^"]*noindex/.test(html);

const NOINDEX = '<meta name="robots" content="noindex">';

export function headTags(page: PageInfo, site: string | undefined): string {
  // No SITE_URL means a preview or local build: keep it out of search results, so it never competes with the site.
  if (!site) return `  ${NOINDEX}`;
  const tags = [
    `<meta property="og:site_name" content="${SITE_NAME}">`,
    `<meta property="og:type" content="${page.path === '/' ? 'website' : 'article'}">`,
    `<meta property="og:title" content="${attr(shortTitle(page.title))}">`,
    `<meta property="og:description" content="${attr(page.description)}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="${attr(shortTitle(page.title))}">`,
    `<meta name="twitter:description" content="${attr(page.description)}">`,
    `<meta name="theme-color" content="#f6f7fa">`,
  ];
  {
    const url = `${site}${page.path}`;
    tags.unshift(`<link rel="canonical" href="${url}">`);
    tags.push(
      `<meta property="og:url" content="${url}">`,
      `<meta property="og:image" content="${site}${OG_IMAGE}">`,
      `<meta property="og:image:width" content="1200">`,
      `<meta property="og:image:height" content="630">`,
      `<meta property="og:image:alt" content="Kirbege: usage-based billing reconciliation">`,
      `<meta name="twitter:image" content="${site}${OG_IMAGE}">`,
      ...structuredData(page, site).map(jsonLd),
    );
  }
  return tags.map((t) => `  ${t}`).join('\n');
}

export function sitemap(pages: PageInfo[], site: string): string {
  const priority = (p: string) => (p === '/' ? '1.0' : p === '/guides/usage-based-billing-reconciliation/' ? '0.9' : p.startsWith('/guides/') ? '0.8' : /^\/(privacy|support)\//.test(p) ? '0.3' : '0.6');
  const urls = [...pages].sort((a, b) => a.path.localeCompare(b.path)).map((p) => `  <url><loc>${site}${p.path}</loc>${p.modified ? `<lastmod>${p.modified}</lastmod>` : ''}<priority>${priority(p.path)}</priority></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

/**
 * /llms.txt: every page with one line on what it is, for an AI agent that is asked to work with Kirbege (the layout
 * of llmstxt.org). The documentation and the guides come first, since they are what an agent follows.
 */
export function llmsTxt(pages: PageInfo[], site: string): string {
  const name = (p: PageInfo) => p.title.replace(/ · Kirbege$/, '');
  const line = (p: PageInfo) => `- [${name(p)}](${site}${p.path}): ${p.description}`;
  const sorted = [...pages].sort((a, b) => a.path.localeCompare(b.path));
  const home = sorted.find((p) => p.path === '/');
  const part = (title: string, list: PageInfo[]) => (list.length ? `\n## ${title}\n\n${list.map(line).join('\n')}\n` : '');
  const docs = sorted.filter((p) => p.path.startsWith('/docs/'));
  const guides = sorted.filter((p) => p.path.startsWith('/guides/'));
  const rest = sorted.filter((p) => p !== home && !docs.includes(p) && !guides.includes(p));
  return `# Kirbege\n\n> ${home?.description ?? ''}\n\nKirbege is a command-line tool that reads billing data and reports discrepancies. It is read-only: it never changes anything at a billing provider. Prompts to hand a task to a coding agent are at ${site}/guides/ai-prompts/.\n${part('Documentation', docs)}${part('Guides', guides)}${part('Optional', rest)}`;
}

export function robots(site: string | undefined): string {
  return `User-agent: *\nAllow: /\n${site ? `\nSitemap: ${site}/sitemap.xml\n` : ''}`;
}

/**
 * What a page of the site may load and run: its own files and nothing else. The pages hold no inline script, no
 * inline style and no handler attributes (a test reads every page for them), every script, stylesheet, font and
 * image is the site's own, and the only request a page makes is to the site's early-access route. So a page that
 * somehow carried someone else's markup could run none of it, and nothing can frame the site or post its forms
 * elsewhere. `data:` images are the small ones a stylesheet inlines.
 */
export const CONTENT_POLICY = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "font-src 'self'", "connect-src 'self'",
  "media-src 'self'", "manifest-src 'self'", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

/**
 * Cloudflare's _headers (Workers static assets and Pages read the same file). Every build: long caching for hashed
 * assets, and basic security headers. Production on its own domain: Cloudflare's own addresses are marked noindex, so
 * only the real domain is indexed: *.workers.dev (the Worker's address, and each preview's, a version prefix on the
 * same subdomain) and *.pages.dev (if the site is ever served by Pages again). Without SITE_URL (a preview build),
 * everything is noindex.
 */
export function headersFile(site: string | undefined): string {
  const out = [
    '/*',
    `  Content-Security-Policy: ${CONTENT_POLICY}`,
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '  X-Frame-Options: DENY',
    ...(site ? [] : ['  X-Robots-Tag: noindex']),
    '',
    '/assets/*',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
  ];
  const host = site ? new URL(site).hostname : '';
  // Never block the address the site itself is served on.
  const cloudflare = [
    { suffix: '.workers.dev', patterns: ['https://:worker.:subdomain.workers.dev/*'] },
    { suffix: '.pages.dev', patterns: ['https://:project.pages.dev/*', 'https://:version.:project.pages.dev/*'] },
  ];
  for (const { suffix, patterns } of cloudflare) {
    if (!site || host.endsWith(suffix)) continue;
    for (const p of patterns) out.push(p, '  X-Robots-Tag: noindex', '');
  }
  return out.join('\n');
}

/**
 * /.well-known/security.txt (RFC 9116): where to report a vulnerability. Contact comes from SECURITY_CONTACT (a
 * mailto: or https: URI). It must expire within a year; each deploy renews it, so it is set 180 days out.
 */
export function securityTxt(site: string, contact: string, now: Date): string {
  if (!/^(mailto:\S+@\S+|https:\/\/\S+)$/.test(contact)) throw new Error(`SECURITY_CONTACT must be a mailto: or https: URI: ${contact}`);
  const expires = new Date(now.getTime() + 180 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return [
    `Contact: ${contact}`,
    `Expires: ${expires}`,
    'Preferred-Languages: en',
    `Canonical: ${site}/.well-known/security.txt`,
    `Policy: ${site}/support/#security`,
    '',
  ].join('\n');
}

/**
 * The day a file last changed, from git: a file's mtime is the checkout time on a build server, which would tell
 * search engines every page changed on every deploy. In a shallow clone (git cannot know) or outside git: empty.
 */
export function lastChanged(file: string): string {
  try {
    const run = (args: string[]) => execFileSync('git', args, { cwd: file.replace(/\/[^/]*$/, ''), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (run(['rev-parse', '--is-shallow-repository']) === 'true') return '';
    // Uncommitted changes: the page is changing now.
    if (run(['status', '--porcelain', '--', file])) return new Date().toISOString().slice(0, 10);
    return run(['log', '-1', '--format=%cs', '--', file]);
  } catch {
    return '';
  }
}

/** SITE_URL without a trailing slash, or undefined. */
export function siteUrl(env = process.env.SITE_URL): string | undefined {
  if (!env) return undefined;
  const u = new URL(env);
  if (u.protocol !== 'https:' && u.hostname !== 'localhost') throw new Error(`SITE_URL must be https: ${env}`);
  return u.origin;
}

export function seoPlugin(inputs: Record<string, string>): Plugin {
  const site = siteUrl();
  const pages: PageInfo[] = [];
  const dates = new Map<string, string>();
  const modified = (file: string) => {
    if (!dates.has(file)) dates.set(file, lastChanged(file));
    return dates.get(file)!;
  };
  return {
    name: 'kirbege-seo',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        if (isNoindex(html)) return html;
        const page = readPage(html, pagePath(ctx.path), ctx.filename ? modified(ctx.filename) : '');
        return html.replace('</head>', `${headTags(page, site)}\n</head>`);
      },
    },
    generateBundle() {
      const placeholders: string[] = [];
      for (const file of Object.values(inputs)) {
        const rel = file.slice(file.indexOf('/apps/website/') + '/apps/website'.length);
        const html = readFileSync(file, 'utf8');
        if (/data-placeholder=/.test(html)) placeholders.push(pagePath(rel));
        pages.push(readPage(html, pagePath(rel), modified(file)));
      }
      this.emitFile({ type: 'asset', fileName: 'robots.txt', source: robots(site) });
      this.emitFile({ type: 'asset', fileName: '_headers', source: headersFile(site) });
      const contact = process.env.SECURITY_CONTACT;
      if (site && contact) this.emitFile({ type: 'asset', fileName: '.well-known/security.txt', source: securityTxt(site, contact, new Date()) });
      else if (site) this.warn('SECURITY_CONTACT is not set: no /.well-known/security.txt (set it to a mailto: or https: address for security reports).');
      if (site && placeholders.length) this.warn(`Placeholders not filled in (shown as-is to visitors and search engines): ${placeholders.join(', ')}`);
      if (site) this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source: sitemap(pages, site) });
      if (site) this.emitFile({ type: 'asset', fileName: 'llms.txt', source: llmsTxt(pages, site) });
      else this.warn('SITE_URL is not set: no canonical URLs, social images, structured data or sitemap. Set it to the site\'s https address when building for production.');
    },
  };
}
