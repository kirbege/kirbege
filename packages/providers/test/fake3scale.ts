import type { FetchLike } from '../src/index.js';

/**
 * A fake 3scale admin portal, in the shapes porta renders (3scale/porta @ 0fb2ef9): collections wrap each item
 * ({"invoices":[{"invoice":{...}}]}), costs are JSON numbers in major units, the token comes in Basic auth.
 */
export function fake3scale(routes: Record<string, (q: URLSearchParams) => unknown>, token = 'tok_3scale') {
  const calls: { method: string; path: string; query: URLSearchParams; auth: string | undefined }[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, query: u.searchParams, auth: init.headers.Authorization });
    if (init.method !== 'GET') throw new Error(`non-GET request: ${init.method}`);
    if (init.headers.Authorization !== `Basic ${Buffer.from(`${token}:`).toString('base64')}`) return { status: 403, text: async () => JSON.stringify({ error: 'Access denied' }) };
    const route = Object.keys(routes).find((r) => new RegExp(`^${r}$`).test(u.pathname));
    if (!route) return { status: 404, text: async () => JSON.stringify({ status: 'Not found' }) };
    return { status: 200, text: async () => JSON.stringify(routes[route]!(u.searchParams)) };
  };
  return { fetch, calls };
}
