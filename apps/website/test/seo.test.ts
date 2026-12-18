/**
 * Search basics for every page, and no broken internal links. Titles and descriptions are what a search result shows:
 * each page gets its own, short enough not to be cut off.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pages } from '../src/pages';
import { CONTENT_POLICY, REPOSITORY, headersFile, headTags, isNoindex, lastChanged, pagePath, readPage, robots, securityTxt, sitemap, siteUrl, structuredData } from '../src/seo';

const ROOT = join(__dirname, '..');
const NOT_FOUND = join(ROOT, '404.html');
const files = Object.values(pages);
const html = (f: string) => readFileSync(f, 'utf8');
const info = (f: string) => readPage(html(f), pagePath(`/${relative(ROOT, f)}`), '2026-12-04');

function allIndexFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (['node_modules', 'dist', 'public', 'og', 'src', 'test'].includes(name)) return [];
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return allIndexFiles(p);
    return name === 'index.html' ? [p] : [];
  });
}

describe('every page', () => {
  it('is built: no page on disk is missing from the build', () => {
    expect(allIndexFiles(ROOT).sort()).toEqual([...files].sort());
  });

  it('has its own title, ending in the site name, at most 65 characters', () => {
    const titles = files.map((f) => info(f).title);
    for (const [i, t] of titles.entries()) {
      expect(t, files[i]).toMatch(/ · Kirbege$/);
      expect(t.length, `${files[i]}: ${t}`).toBeLessThanOrEqual(65);
    }
    expect(new Set(titles).size).toBe(titles.length);
  });

  it('has its own description, 70 to 160 characters', () => {
    const ds = files.map((f) => info(f).description);
    for (const [i, d] of ds.entries()) {
      expect(d.length, `${files[i]}: ${d.length}`).toBeGreaterThanOrEqual(70);
      expect(d.length, `${files[i]}: ${d.length}`).toBeLessThanOrEqual(160);
    }
    expect(new Set(ds).size).toBe(ds.length);
  });

  it('has exactly one h1, and lang="en"', () => {
    for (const f of files) {
      expect(html(f).match(/<h1[\s>]/g)?.length, f).toBe(1);
      expect(html(f), f).toContain('<html lang="en">');
    }
  });

  it('links only to pages and files that exist, and to anchors that exist', () => {
    const publicDir = join(ROOT, 'public');
    const broken: string[] = [];
    for (const f of [...files, NOT_FOUND]) {
      for (const [, href] of html(f).matchAll(/href="(\/[^"]*)"/g)) {
        if (href.startsWith('/src/') || href === '/favicon.svg') continue;
        const [path, anchor] = href.replace(/\?[^#]*/, '').split('#') as [string, string | undefined];
        const target = path === '' || path === '/' ? join(ROOT, 'index.html') : path.endsWith('/') ? join(ROOT, path, 'index.html') : join(publicDir, path);
        if (!existsSync(target)) { broken.push(`${relative(ROOT, f)} → ${href}`); continue; }
        // Pages filled in at build time (the provider matrix, the accuracy results) get their anchors then.
        const generated = /<!-- (provider-matrix|accuracy-results)[^>]*-->/.test(html(target));
        if (anchor && target.endsWith('.html') && !generated && !new RegExp(`id="${anchor}"`).test(html(target))) broken.push(`${relative(ROOT, f)} → ${href} (no #${anchor})`);
      }
    }
    expect(broken).toEqual([]);
  });
});

describe('head tags and sitemap', () => {
  const site = 'https://kirbege.example';
  const home = info(pages.home!);
  const guide = info(pages.guideReconciliation!);

  it('adds canonical, Open Graph and structured data only when the site address is known', () => {
    const withSite = headTags(guide, site);
    expect(withSite).toContain(`<link rel="canonical" href="${site}/guides/usage-based-billing-reconciliation/">`);
    expect(withSite).toContain(`<meta property="og:image" content="${site}/og.png">`);
    expect(withSite).toContain('application/ld+json');
    const without = headTags(guide, undefined);
    expect(without).not.toContain('canonical');
    expect(without).not.toContain('ld+json');
  });

  it('a build without the site address (a preview) asks not to be indexed, in the page and in the headers', () => {
    expect(headTags(guide, undefined)).toContain('<meta name="robots" content="noindex">');
    expect(headTags(guide, site)).not.toContain('noindex');
    expect(headersFile(undefined)).toMatch(/^\/\*\n(?: {2}.+\n)*? {2}X-Robots-Tag: noindex$/m);
  });

  it('every address is served with a content policy that allows the site\'s own files only, and the pages need no more', () => {
    for (const built of [headersFile(undefined), headersFile(site)]) {
      const first = built.split('\n\n')[0]!;
      expect(first).toContain(`  Content-Security-Policy: ${CONTENT_POLICY}`);
    }
    expect(CONTENT_POLICY).toContain("default-src 'none'");
    expect(CONTENT_POLICY).toContain("script-src 'self'");
    expect(CONTENT_POLICY).not.toMatch(/unsafe|https?:|\*/);
    // What the policy refuses must not be in a page: a script without a file, a style element or attribute, a handler
    // attribute, a javascript: link, or anything loaded from another site.
    for (const f of [...allIndexFiles(ROOT), NOT_FOUND]) {
      const page = html(f);
      const name = relative(ROOT, f);
      for (const tag of page.match(/<script\b[^>]*>/g) ?? []) {
        if (/type="application\/ld\+json"/.test(tag)) continue; // data, not a script
        expect(tag, name).toMatch(/\bsrc="\/[^"/]/);
      }
      expect(page, name).not.toMatch(/<style\b/);
      expect(page, name).not.toMatch(/<[a-z][^>]*\sstyle\s*=/i);
      expect(page, name).not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/i);
      expect(page, name).not.toMatch(/(?:href|src|action)\s*=\s*"\s*javascript:/i);
      expect(page, name).not.toMatch(/<(?:script|link|img|video|audio|source|iframe|object|embed)\b[^>]*\s(?:src|href|poster)="(?:https?:)?\/\/(?!kirbege\.com)/i);
      expect(page, name).not.toMatch(/<form\b[^>]*\saction="(?:https?:)?\/\//i);
    }
  });

  it('production on its own domain marks the workers.dev and pages.dev addresses noindex', () => {
    const own = headersFile(site);
    expect(own).toContain('https://:worker.:subdomain.workers.dev/*\n  X-Robots-Tag: noindex');
    expect(own).toContain('https://:project.pages.dev/*\n  X-Robots-Tag: noindex');
    expect(own).toContain('https://:version.:project.pages.dev/*\n  X-Robots-Tag: noindex');
    expect(own.split('\n\n')[0]).not.toContain('X-Robots-Tag');
    expect(own).toContain('/assets/*\n  Cache-Control: public, max-age=31536000, immutable');
  });

  it('never blocks the address the site is served on', () => {
    const workers = headersFile('https://kirbege.someone.workers.dev');
    expect(workers).not.toContain('workers.dev/*');
    expect(workers).toContain('https://:project.pages.dev/*');
    const pages = headersFile('https://kirbege.pages.dev');
    expect(pages).not.toContain('pages.dev/*');
    expect(pages).toContain('https://:worker.:subdomain.workers.dev/*');
  });

  it('structured data: the software with only the free offer on the home page; breadcrumbs and an article for guides', () => {
    const h = structuredData(home, site) as Record<string, unknown>[];
    const app = h.find((x) => x['@type'] === 'SoftwareApplication')!;
    expect(app.offers).toMatchObject({ price: '0', priceCurrency: 'USD' });
    expect(app.sameAs).toEqual([REPOSITORY]);
    expect(h.find((x) => x['@type'] === 'Organization')!.sameAs).toEqual([REPOSITORY]);
    const g = structuredData(guide, site) as Record<string, unknown>[];
    expect(g.map((x) => x['@type'])).toEqual(['BreadcrumbList', 'TechArticle']);
    expect((g[0]!.itemListElement as { name: string }[]).map((x) => x.name)).toEqual(['Kirbege', 'Guides', 'Usage-based billing reconciliation: a checklist']);
  });

  it('never lets page text close the script tag', () => {
    const evil = { ...guide, description: 'a </script><script>alert(1)</script>' };
    expect(headTags(evil, site)).not.toMatch(/<\/script><script>alert/);
  });

  it('the sitemap lists every page once; robots.txt points to it', () => {
    const xml = sitemap(files.map(info), site);
    expect(xml.match(/<loc>/g)?.length).toBe(files.length);
    expect(xml).toContain(`<loc>${site}/</loc>`);
    expect(robots(site)).toContain(`Sitemap: ${site}/sitemap.xml`);
    expect(robots(undefined)).not.toContain('Sitemap');
  });

  it('leaves lastmod out when the date is unknown, rather than guess', () => {
    const xml = sitemap([{ ...guide, modified: '' }, { ...home, modified: '2026-12-01' }], site);
    expect(xml).toContain(`<loc>${site}/</loc><lastmod>2026-12-01</lastmod>`);
    expect(xml).toContain(`<loc>${site}/guides/usage-based-billing-reconciliation/</loc><priority>`);
  });

  it('dates a page by its last change in git, or not at all', () => {
    expect(lastChanged(pages.privacy!)).toMatch(/^(\d{4}-\d{2}-\d{2})?$/);
    expect(lastChanged('/nonexistent/dir/index.html')).toBe('');
  });

  it('security.txt names the contact, expires within a year, and points to the policy', () => {
    const txt = securityTxt(site, 'mailto:security@kirbege.example', new Date('2026-12-06T00:00:00Z'));
    expect(txt).toContain('Contact: mailto:security@kirbege.example\n');
    expect(txt).toContain('Expires: 2027-06-04T00:00:00Z\n');
    expect(txt).toContain(`Canonical: ${site}/.well-known/security.txt\n`);
    expect(txt).toContain(`Policy: ${site}/support/#security\n`);
    expect(() => securityTxt(site, 'security@kirbege.example', new Date())).toThrow(/mailto/);
  });

  it('SITE_URL must be https', () => {
    expect(siteUrl('https://kirbege.example/')).toBe('https://kirbege.example');
    expect(() => siteUrl('http://kirbege.example')).toThrow(/https/);
    expect(siteUrl(undefined)).toBeUndefined();
  });
});

describe('the 404 page', () => {
  const page = readFileSync(NOT_FOUND, 'utf8');

  it('is noindex, not a page of the site, and gets no canonical URL', () => {
    expect(isNoindex(page)).toBe(true);
    expect(Object.values(pages)).not.toContain(NOT_FOUND);
    expect(page).not.toContain('rel="canonical"');
  });

  it('has a title, one h1, and links back into the site', () => {
    expect(page).toContain('<title>Page not found · Kirbege</title>');
    expect(page.match(/<h1[\s>]/g)?.length).toBe(1);
    expect(page).toContain('href="/guides/"');
  });

  it('links every page to the source on GitHub, and every link into the repository to a file that exists', () => {
    const repoRoot = join(ROOT, '..', '..');
    const missing: string[] = [];
    for (const f of [...files, NOT_FOUND]) {
      const text = html(f);
      expect(text, relative(ROOT, f)).toContain(`<a href="${REPOSITORY}">GitHub</a>`);
      for (const [, path] of text.matchAll(new RegExp(`href="${REPOSITORY}/(?:blob|tree)/main/([^"#]+)`, 'g'))) {
        if (!existsSync(join(repoRoot, path!))) missing.push(`${relative(ROOT, f)} → ${path}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
