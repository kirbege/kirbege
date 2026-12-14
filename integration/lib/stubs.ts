/** What the stubbed Stripe, Resend and Slack received (integration/stubs/stub-server.mjs). */
import { env } from './env.js';

export interface StubRequest {
  seq: number;
  at: string;
  host: string;
  method: string;
  path: string;
  query: string;
  auth: string;
  contentType: string | null;
  body: unknown;
  status: number;
  /** A write to Stripe other than the OAuth token exchange: must never happen. */
  write: boolean;
}

export async function stubRequests(host?: 'api.stripe.com' | 'api.resend.com' | 'hooks.slack.com'): Promise<StubRequest[]> {
  const res = await fetch(`${env.stubs}/requests${host ? `?host=${host}` : ''}`);
  if (!res.ok) throw new Error(`stub control answered ${res.status}`);
  return (await res.json()) as StubRequest[];
}

export interface Email { to: string; subject: string; text: string; from: string }

/** Every email the hub sent through the stubbed Resend to this address, oldest first. */
export async function emailsTo(to: string): Promise<Email[]> {
  return (await stubRequests('api.resend.com'))
    .map((r) => r.body as { to: string[]; subject: string; text: string; from: string })
    .filter((b) => b.to.includes(to))
    .map((b) => ({ to, subject: b.subject, text: b.text, from: b.from }));
}

/** Waits for an email to `to` that matches; mail is sent while the request is answered, so this is usually at once. */
export async function waitForEmail(to: string, match: (m: Email) => boolean = () => true, after = 0, timeoutMs = 10_000): Promise<Email> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const found = (await emailsTo(to)).slice(after).find(match);
    if (found) return found;
    if (Date.now() > until) throw new Error(`no email to ${to} matched within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Slack messages that reached one webhook (its unique path). */
export async function slackPosts(path: string): Promise<{ text: string; status: number }[]> {
  return (await stubRequests('hooks.slack.com')).filter((r) => r.path === path).map((r) => ({ text: (r.body as { text: string }).text, status: r.status }));
}

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = 10_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
