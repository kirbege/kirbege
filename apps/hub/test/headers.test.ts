/**
 * Security headers on every response: what the weekly ZAP baseline scan (ci/security.gitlab-ci.yml) checks from the
 * outside, checked here on each change.
 */
import { describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';

describe('security headers', () => {
  it('every page, signed in or not, and the static files, carry them', async () => {
    const { Browser } = await startHub();
    const b = new Browser();
    for (const path of ['/login', '/static/hub.css', '/healthz', '/no-such-page']) {
      const { res } = await b.get(path);
      const h = (n: string) => res.headers.get(n);
      expect(h('content-security-policy'), path).toContain("default-src 'none'");
      expect(h('content-security-policy'), path).toContain("frame-ancestors 'none'");
      expect(h('x-content-type-options'), path).toBe('nosniff');
      expect(h('referrer-policy'), path).toBe('same-origin');
      expect(h('permissions-policy'), path).toContain('camera=()');
      expect(h('cross-origin-opener-policy'), path).toBe('same-origin');
      expect(h('cross-origin-embedder-policy'), path).toBe('require-corp');
      expect(h('cross-origin-resource-policy'), path).toBe('same-origin');
    }
  });

  it('pages are not cached; static files may be', async () => {
    const { Browser } = await startHub();
    const b = new Browser();
    expect((await b.get('/login')).res.headers.get('cache-control')).toBe('no-store');
    expect((await b.get('/static/hub.css')).res.headers.get('cache-control')).not.toBe('no-store');
  });
});
