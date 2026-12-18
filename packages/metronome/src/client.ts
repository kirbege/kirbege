/**
 * The Metronome client: the shared read-only client (@kirbege/providers) with Metronome's address, its token and the
 * list of reads Metronome exposes as POST.
 *
 * Metronome API tokens do not say whether they belong to a sandbox or to production, and no response says so
 * either. So every Metronome token is treated as possibly live:
 *   - it is used only with explicit consent (allowLiveRead, the CLI's --allow-live-read);
 *   - only reads are sent: GET, plus the queries in READ_ONLY_POSTS. The shared client refuses any other POST before
 *     it is sent, and has no other method;
 *   - the token is never logged: errors are passed through redact().
 * Ask Metronome support for a token scoped to read-only access.
 */

import { ProviderSafetyError, ReadOnlyClient, type ClientOptions } from '@kirbege/providers';

export type { FetchLike } from '@kirbege/providers';

/** Metronome endpoints that are queries although they use POST. Nothing else may be POSTed. */
export const READ_ONLY_POSTS = new Set([
  '/v1/usage', '/v1/usage/groups',
  // Pricing reads (drift, import): Metronome's contract-pricing API reads with POST.
  '/v1/contract-pricing/rate-cards/getRates', '/v1/contract-pricing/rate-cards/get', '/v1/contract-pricing/products/get',
  // Contract reads (assure): a customer's overrides, commits and credits. "For a given customer, lists a page of
  // their contracts" (Metronome API reference). Added with the owner's written approval, 2026-12-09.
  '/v2/contracts/list',
]);

/** What a Metronome client may be given: nothing that changes how a key is trusted or sent (no testData, no basicAuth). */
export type MetronomeClientOptions = Pick<ClientOptions, 'fetch' | 'baseUrl' | 'allowLiveRead' | 'retry' | 'timeoutMs' | 'deadlineMs' | 'signal'>;

export class MetronomeClient extends ReadOnlyClient {
  /**
   * timeoutMs: how long one request may take to answer completely (default 60 s). deadlineMs: how long a call may
   * take with its retries and waits (default 180 s). signal: cancels this client's requests.
   */
  constructor(token: string | undefined, opts: MetronomeClientOptions = {}) {
    if (!token?.trim()) throw new ProviderSafetyError('No Metronome token. Set METRONOME_API_TOKEN to an API token, ideally one Metronome support has scoped to read-only access.');
    const { fetch, baseUrl, allowLiveRead, retry, timeoutMs, deadlineMs, signal } = opts;
    // Named one by one: an option this client does not take (testData would skip the consent) cannot ride along.
    super('Metronome', token, 'METRONOME_API_TOKEN', 'https://api.metronome.com', {
      ...(fetch ? { fetch } : {}), ...(baseUrl !== undefined ? { baseUrl } : {}), ...(allowLiveRead !== undefined ? { allowLiveRead } : {}),
      ...(retry ? { retry } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(deadlineMs !== undefined ? { deadlineMs } : {}), ...(signal ? { signal } : {}),
      readOnlyPosts: READ_ONLY_POSTS,
    });
  }
}
