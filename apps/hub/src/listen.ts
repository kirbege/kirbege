/**
 * Starting the HTTP server, on the address the configuration chose (config.ts, HUB_HOST; 127.0.0.1 by default).
 *
 * The address is always passed: @hono/node-server's serve() hands `hostname` straight to Node's server.listen(), and
 * without one Node listens on every interface (:: or 0.0.0.0), which would put a local hub on the network.
 */
import { serve, type ServerType } from '@hono/node-server';
import type { HubEnvConfig } from './config.js';

export type FetchHandler = (req: Request) => Response | Promise<Response>;

export function listen(fetch: FetchHandler, cfg: Pick<HubEnvConfig, 'host' | 'port'>, onListening?: (address: { address: string; port: number }) => void): ServerType {
  if (!cfg.host) throw new Error('listen() needs an address: an empty one would listen on every interface');
  return serve({ fetch, port: cfg.port, hostname: cfg.host }, (info) => onListening?.({ address: info.address, port: info.port }));
}

/** The hosts a local-only hub answers to: its base URL's host and the loopback names (app.ts, allowedHosts). */
export function localHosts(baseUrl: string): string[] {
  const own = new URL(baseUrl).hostname.toLowerCase();
  return [...new Set([own, 'localhost', '127.0.0.1', '[::1]'])];
}
