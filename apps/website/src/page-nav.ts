// Navigation inside long pages, filled in at build time so it can never drift from the headings and pages it lists.
//
//   <!-- on-this-page -->  the page's own sections (every <h2 id>), as a list near the top;
//   <!-- docs-nav -->      the documentation's pages, the current one marked, with its sections under it;
//   <!-- docs-pager -->    the previous and the next documentation page.
//
// The documentation used to be one page. DOCS_MOVED says where each of its old sections went: site.ts sends a
// visitor who follows an old /docs/#section link to the new place.
import type { Plugin } from 'vite';
import { pagePath } from './seo';

export const ON_THIS_PAGE = '<!-- on-this-page -->';
export const DOCS_NAV = '<!-- docs-nav -->';
export const DOCS_PAGER = '<!-- docs-pager -->';

export interface NavLink { path: string; label: string }

/** The documentation, in reading order. */
export const DOCS_PAGES: NavLink[] = [
  { path: '/docs/', label: 'Start here' },
  { path: '/docs/reconcile/', label: 'Reconcile a billing period' },
  { path: '/docs/report/', label: 'Read the report' },
  { path: '/docs/leakage-scenarios/', label: 'Revenue leakage scenarios' },
  { path: '/docs/invoice-close/', label: 'Before the invoice closes' },
  { path: '/docs/testing/', label: 'Test your billing code' },
  { path: '/docs/rules/', label: 'Pricing and event rules' },
  { path: '/docs/hub/', label: 'Hosted hub' },
  { path: '/docs/cli/', label: 'CLI reference' },
];

/** Pages outside the documentation that its readers look for. */
export const DOCS_RELATED: NavLink[] = [
  { path: '/guides/', label: 'Guides' },
  { path: '/providers/', label: 'Provider matrix' },
  { path: '/trust/', label: 'Trust model' },
];

export { DOCS_MOVED } from './docs-moved';

export interface Section { id: string; title: string }

/** The page's sections: every <h2> with an id, in order. Titles keep their escaping and lose their tags. */
export function sections(html: string): Section[] {
  return [...html.matchAll(/<h2 id="([^"]+)"[^>]*>([\s\S]*?)<\/h2>/g)].map(([, id, inner]) => ({
    id: id!,
    title: inner!.replace(/<small[\s\S]*?<\/small>/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
  }));
}

const sectionList = (list: Section[]) => `<ul>${list.map((s) => `<li><a href="#${s.id}">${s.title}</a></li>`).join('')}</ul>`;

/** A list of the page's sections. A page with fewer than three has nothing worth listing. */
export function renderOnThisPage(html: string): string {
  const list = sections(html);
  if (list.length < 3) return '';
  return `<nav class="on-this-page" aria-labelledby="on-this-page"><p id="on-this-page">On this page</p>${sectionList(list)}</nav>`;
}

export function renderDocsNav(path: string, html: string): string {
  const here = sections(html);
  const pages = DOCS_PAGES.map((p) => (p.path === path
    ? `<li><a href="${p.path}" aria-current="page">${p.label}</a>${here.length ? sectionList(here) : ''}</li>`
    : `<li><a href="${p.path}">${p.label}</a></li>`)).join('');
  const related = DOCS_RELATED.map((p) => `<li><a href="${p.path}">${p.label}</a></li>`).join('');
  return `<nav class="docs-nav" aria-labelledby="docs-nav-title"><p id="docs-nav-title">Documentation</p><ul class="docs-pages">${pages}</ul><ul class="docs-related">${related}</ul></nav>`;
}

export function renderDocsPager(path: string): string {
  const i = DOCS_PAGES.findIndex((p) => p.path === path);
  if (i < 0) return '';
  const prev = DOCS_PAGES[i - 1];
  const next = DOCS_PAGES[i + 1];
  // The empty span keeps "next" on the right when there is no previous page.
  return `<nav class="guide-next" aria-label="Documentation pages">${prev ? `<a href="${prev.path}">← ${prev.label}</a>` : '<span></span>'}${next ? `<a href="${next.path}">${next.label} →</a>` : ''}</nav>`;
}

/** Fills the three markers. It runs after the generated sections are in, so their headings are listed too. */
export function fillPageNav(html: string, path: string): string {
  let out = html;
  if (out.includes(ON_THIS_PAGE)) out = out.replace(ON_THIS_PAGE, renderOnThisPage(out));
  if (out.includes(DOCS_PAGER)) out = out.replace(DOCS_PAGER, renderDocsPager(path));
  if (out.includes(DOCS_NAV)) out = out.replace(DOCS_NAV, renderDocsNav(path, out));
  return out;
}

export function pageNavPlugin(): Plugin {
  return {
    name: 'kirbege-page-nav',
    transformIndexHtml(html, ctx) {
      return fillPageNav(html, pagePath(ctx.path));
    },
  };
}
