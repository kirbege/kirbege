/**
 * The documentation's own navigation: every page is listed once, each page's sections are the headings it really has,
 * and every section of the old single page still leads somewhere.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pages } from '../src/pages';
import { DOCS_MOVED, DOCS_NAV, DOCS_PAGER, DOCS_PAGES, DOCS_RELATED, ON_THIS_PAGE, fillPageNav, renderDocsNav, renderDocsPager, renderOnThisPage, sections } from '../src/page-nav';
import { pagePath } from '../src/seo';

const ROOT = join(__dirname, '..');
const pathOf = (file: string) => pagePath(`/${relative(ROOT, file)}`);
const fileOf = (path: string) => join(ROOT, path, 'index.html');
const read = (path: string) => readFileSync(fileOf(path), 'utf8');
const docs = Object.values(pages).map(pathOf).filter((p) => p.startsWith('/docs/'));

describe('the documentation pages', () => {
  it('are all in the navigation, once each, and nothing else is', () => {
    expect(DOCS_PAGES.map((p) => p.path).sort()).toEqual([...docs].sort());
    expect(new Set(DOCS_PAGES.map((p) => p.label)).size).toBe(DOCS_PAGES.length);
    for (const p of DOCS_RELATED) expect(existsSync(fileOf(p.path)), p.path).toBe(true);
  });

  it('each ask for the page list and the previous and next page; all but the start page list their own sections', () => {
    for (const path of docs) {
      const html = read(path);
      expect(html, path).toContain(DOCS_NAV);
      expect(html, path).toContain(DOCS_PAGER);
      // The page comes before the page list in the source, so a phone and a screen reader meet the content first.
      expect(html.indexOf('</main>'), path).toBeLessThan(html.indexOf(DOCS_NAV));
      if (path !== '/docs/') {
        expect(html, path).toContain(ON_THIS_PAGE);
        expect(html, path).toContain('<nav class="crumbs" aria-label="Breadcrumb"><a href="/docs/">Documentation</a>');
      }
    }
  });

  it('mark the current page and put its sections under it', () => {
    const html = '<h1>Rules</h1><h2 id="pricing">Pricing rules</h2><h2 id="events">Event <code>rules</code></h2><h2>No id</h2>';
    const nav = renderDocsNav('/docs/rules/', html);
    expect(nav.match(/aria-current="page"/g)).toHaveLength(1);
    expect(nav).toContain('<a href="/docs/rules/" aria-current="page">Pricing and event rules</a><ul><li><a href="#pricing">Pricing rules</a></li><li><a href="#events">Event rules</a></li></ul>');
    for (const p of [...DOCS_PAGES, ...DOCS_RELATED]) expect(nav.match(new RegExp(`href="${p.path}"`, 'g')), p.path).toHaveLength(1);
  });

  it('link the previous and the next page, and neither past the ends', () => {
    expect(renderDocsPager('/docs/')).toBe('<nav class="guide-next" aria-label="Documentation pages"><span></span><a href="/docs/reconcile/">Reconcile a billing period →</a></nav>');
    const last = DOCS_PAGES.at(-1)!;
    expect(renderDocsPager(last.path)).toBe(`<nav class="guide-next" aria-label="Documentation pages"><a href="${DOCS_PAGES.at(-2)!.path}">← ${DOCS_PAGES.at(-2)!.label}</a></nav>`);
    expect(renderDocsPager('/guides/')).toBe('');
  });
});

describe('a page\'s list of its own sections', () => {
  it('lists every h2 that has an id, in order, without its tags', () => {
    const html = '<h2 id="a">One &amp; two</h2><p>x</p><h2 id="b" class="x">Three <small>(four)</small></h2><h2 id="c"><code>five</code></h2>';
    expect(sections(html)).toEqual([{ id: 'a', title: 'One &amp; two' }, { id: 'b', title: 'Three' }, { id: 'c', title: 'five' }]);
    expect(renderOnThisPage(html)).toBe('<nav class="on-this-page" aria-labelledby="on-this-page"><p id="on-this-page">On this page</p><ul><li><a href="#a">One &amp; two</a></li><li><a href="#b">Three</a></li><li><a href="#c">five</a></li></ul></nav>');
  });

  it('is left out when there are fewer than three sections', () => {
    expect(renderOnThisPage('<h2 id="a">One</h2><h2 id="b">Two</h2>')).toBe('');
  });

  it('fills every marker, and leaves a page without markers alone', () => {
    const page = `<main><h1>T</h1>${ON_THIS_PAGE}<h2 id="a">A</h2><h2 id="b">B</h2><h2 id="c">C</h2>${DOCS_PAGER}</main>${DOCS_NAV}`;
    const out = fillPageNav(page, '/docs/cli/');
    expect(out).not.toMatch(/<!-- (on-this-page|docs-nav|docs-pager) -->/);
    expect(out.match(/href="#a"/g)).toHaveLength(2);
    expect(fillPageNav('<main><h2 id="a">A</h2></main>', '/x/')).toBe('<main><h2 id="a">A</h2></main>');
  });

  it('every page that asks for the list has ids on its sections', () => {
    for (const file of Object.values(pages)) {
      const html = readFileSync(file, 'utf8');
      if (!html.includes(ON_THIS_PAGE)) continue;
      const withId = sections(html).length;
      const all = html.match(/<h2[\s>]/g)?.length ?? 0;
      // A page filled in at build time (the leakage scenarios, the provider matrix) gets its sections then.
      if (/<!-- (leakage-scenarios|provider-matrix) -->/.test(html)) continue;
      expect(withId, relative(ROOT, file)).toBe(all);
      expect(withId, relative(ROOT, file)).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('sections of the old single documentation page', () => {
  it('each lead to a page that exists, and to an id on it', () => {
    for (const [old, target] of Object.entries(DOCS_MOVED)) {
      const [path, anchor] = target.split('#') as [string, string | undefined];
      expect(existsSync(fileOf(path)), `${old} → ${target}`).toBe(true);
      if (anchor) expect(read(path), `${old} → ${target}`).toContain(`id="${anchor}"`);
    }
  });

  it('none is still a section of the start page: a link to one that stayed must not be sent away', () => {
    const start = read('/docs/');
    for (const old of Object.keys(DOCS_MOVED)) expect(start, old).not.toContain(`id="${old}"`);
  });
});
