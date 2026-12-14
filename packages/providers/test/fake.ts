import type { FetchLike } from '../src/index.js';

/** A fake provider API: routes by path, records every request, and refuses anything but GET. */
export function fakeApi(routes: Record<string, (q: URLSearchParams) => unknown>, key = 'secret_key_123') {
  const calls: { method: string; path: string; query: URLSearchParams }[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, query: u.searchParams });
    if (init.method !== 'GET') throw new Error(`non-GET request: ${init.method}`);
    if (init.headers.Authorization !== `Bearer ${key}`) return { status: 401, text: async () => JSON.stringify({ error: 'Unauthorized' }) };
    const path = u.pathname.replace(/^\/(api\/)?v1/, '');
    const route = Object.keys(routes).find((r) => new RegExp(`^${r}$`).test(path));
    if (!route) return { status: 404, text: async () => JSON.stringify({ error: 'Not Found', code: 'not_found' }) };
    return { status: 200, text: async () => JSON.stringify(routes[route]!(u.searchParams)) };
  };
  return { fetch, calls };
}
