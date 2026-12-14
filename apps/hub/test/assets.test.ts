/**
 * The hub's own stylesheet, fonts and artwork. Everything a page loads comes from this origin, so each file the
 * pages and the stylesheet ask for must be one the hub serves, with the security headers, and the route that
 * serves fonts must serve nothing else.
 */
import { describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';

describe('the hub\'s own fonts, stylesheet and artwork', () => {
  it('serves each file with its type, cacheable, under the security headers', async () => {
    const { Browser } = await startHub();
    const b = new Browser();
    const files: [string, string][] = [
      ['/static/fonts/ibm-plex-sans-latin-wght-normal.woff2', 'font/woff2'],
      ['/static/fonts/ibm-plex-mono-latin-400-normal.woff2', 'font/woff2'],
      ['/static/fonts/ibm-plex-mono-latin-500-normal.woff2', 'font/woff2'],
      ['/static/guilloche.svg', 'image/svg+xml'],
      ['/favicon.ico', 'image/svg+xml'],
    ];
    for (const [path, type] of files) {
      const { res } = await b.get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toBe(type);
      // Files under /static/ may be cached; everything else the hub sends, the favicon included, is no-store.
      if (path.startsWith('/static/')) expect(res.headers.get('cache-control'), path).toContain('max-age=');
      expect(res.headers.get('cross-origin-resource-policy'), path).toBe('same-origin');
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
    }
  });

  it('serves only the fonts it names: no other file, and no path out of the folder', async () => {
    const { Browser } = await startHub();
    const b = new Browser();
    for (const path of ['/static/fonts/OFL.txt', '/static/fonts/hub.css', '/static/fonts/..%2Fhub.css', '/static/fonts/..%2F..%2Fpackage.json', '/static/fonts/', '/static/fonts/constructor', '/static/fonts/__proto__', '/static/fonts/toString']) {
      expect((await b.get(path)).res.status, path).toBe(404);
    }
  });

  it('a page asks only for files the hub serves, and the policy allows fonts from this origin alone', async () => {
    const { Browser } = await startHub();
    const b = new Browser();
    const page = await b.get('/login');
    expect(page.res.headers.get('content-security-policy')).toContain("font-src 'self';");
    // The stylesheet's address carries a version: a new release's pages are never laid out by a cached older stylesheet.
    const sheet = /<link rel="stylesheet" href="(\/static\/hub\.css\?v=[0-9a-f]{10})">/.exec(page.text)?.[1];
    expect(sheet).toBeTruthy();
    const preload = /<link rel="preload" href="([^"]+)" as="font" type="font\/woff2" crossorigin>/.exec(page.text)?.[1];
    expect(preload).toBe('/static/fonts/ibm-plex-sans-latin-wght-normal.woff2');
    const css = await b.get(sheet!);
    expect(css.res.status).toBe(200);
    const asked = [...new Set([...css.text.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]!))];
    expect(asked.length).toBeGreaterThanOrEqual(4);
    for (const url of asked) {
      expect(url.startsWith('/static/'), url).toBe(true);
      expect((await b.get(url)).res.status, url).toBe(200);
    }
    // No page pulls a style or a font from anywhere else.
    expect(page.text).not.toMatch(/https?:\/\/[^"']*\.(css|woff2?)/);
  });

  it('inside a project the page is the app shell; elsewhere it is the plain one', async () => {
    const { Browser } = await startHub();
    const b = await new Browser().signIn('shell@example.com');
    const org = await b.setUp('Shell Co');
    const inside = (await b.get(org.base)).text;
    expect(inside).toContain('<body class="app at-overview">');
    expect(inside).toContain(`href="${org.base}" aria-current="page">Overview</a>`);
    expect(inside).toContain('<span class="org">Shell Co</span>');
    expect(inside).toContain('<main class="wrap" id="main">');
    const account = (await b.get('/account')).text;
    expect(account).toContain('<body class="plain">');
    expect(account).not.toContain('<nav class="main"');
  });
});

describe('the stylesheet is cached and compressed', () => {
  it('is immutable for a year at its current hash, an hour otherwise, and compressed only when asked', async () => {
    const { CSS, CSS_VERSION } = await import('../src/assets.js');
    const { brotliDecompressSync, gunzipSync } = await import('node:zlib');
    const hub = await startHub();
    const at = (q: string, enc?: string) => hub.app.request(`http://hub.test/static/hub.css${q}`, enc ? { headers: { 'Accept-Encoding': enc } } : {});
    expect((await at(`?v=${CSS_VERSION}`)).headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect((await at('?v=0000000000')).headers.get('cache-control')).toBe('public, max-age=3600');
    const plain = await at('');
    expect(plain.headers.get('content-encoding')).toBeNull();
    expect(await plain.text()).toBe(CSS);
    const br = await at('', 'gzip, deflate, br');
    expect(br.headers.get('content-encoding')).toBe('br');
    expect(br.headers.get('vary')).toContain('Accept-Encoding');
    expect(brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString()).toBe(CSS);
    const gz = await at('', 'gzip');
    expect(gz.headers.get('content-encoding')).toBe('gzip');
    expect(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString()).toBe(CSS);
    // Pages are never compressed (BREACH): the login page answers in plain text whatever is accepted.
    expect((await hub.app.request('http://hub.test/login', { headers: { 'Accept-Encoding': 'br, gzip' } })).headers.get('content-encoding')).toBeNull();
  }, 60_000);
});
