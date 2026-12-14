import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { AUTHORIZATION_VALUE, STRIPE_API_KEY, createHttpClient } from '@stripe/ui-extension-sdk/http_client';
import { scanStripe, StripeClient, type ScanResult } from '@kirbege/stripe';
import { dashboardFetch, type DashboardHttpClient } from './dashboardFetch';

export type ScanState =
  | { status: 'idle' }
  | { status: 'running'; days: number }
  | { status: 'done'; days: number; result: ScanResult; at: Date }
  | { status: 'failed'; days: number; message: string };

interface ScanApi { state: ScanState; mode: 'live' | 'test'; run: (days: number) => void }

const ScanCtx = createContext<ScanApi | null>(null);

/**
 * Holds the latest scan for every route of the full page, so opening a finding and coming back keeps the result.
 * Nothing is stored anywhere else: the result lives in this page until the user leaves it.
 */
export function ScanProvider({ mode, children }: { mode: 'live' | 'test'; children: ReactNode }) {
  const [state, setState] = useState<ScanState>({ status: 'idle' });
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const run = useCallback((days: number) => {
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setState({ status: 'running', days });
    // The app's permissions are read-only, and the client is GET-only (oauth): live data is read, never changed.
    const client = new StripeClient(STRIPE_API_KEY, {
      fetch: dashboardFetch(createHttpClient() as unknown as DashboardHttpClient, AUTHORIZATION_VALUE),
      oauth: { livemode: mode === 'live' },
      allowLiveRead: true,
      signal: ac.signal,
    });
    scanStripe(client, { now: new Date(), days }).then(
      (result) => { if (!ac.signal.aborted) setState({ status: 'done', days, result, at: new Date() }); },
      (err: unknown) => { if (!ac.signal.aborted) setState({ status: 'failed', days, message: err instanceof Error ? err.message : String(err) }); },
    );
  }, [mode]);

  return <ScanCtx.Provider value={{ state, mode, run }}>{children}</ScanCtx.Provider>;
}

export function useScan(): ScanApi {
  const v = useContext(ScanCtx);
  if (!v) throw new Error('useScan outside ScanProvider');
  return v;
}
