/**
 * The website's one server-side route: the early-access form on the pricing page.
 *
 * The site is static files. Cloudflare runs this Worker only for /api/* (`run_worker_first` in wrangler.jsonc) and
 * serves everything else straight from the built pages.
 *
 *   GET  /api/early-access   {"open": true} once the mail key is set, so the page shows the form only when it works
 *   POST /api/early-access   {"email", "interest", "source"}: sends the request to the support mailbox as an email
 *
 * Nothing is stored here. The visitor's email address goes to Resend, which delivers the message, and nowhere else;
 * it is never logged. The Resend key is a Worker secret (`npx wrangler secret put RESEND_API_KEY`) and is never
 * returned or logged. See docs/legal/SUBPROCESSORS.md and DATA_INVENTORY.md.
 */
export interface Env {
  /** The built pages. */
  ASSETS: { fetch(request: Request): Promise<Response> };
  /** A Resend API key that may only send. Without it the form stays closed and the page keeps its email button. */
  RESEND_API_KEY?: string;
  /** The sender, at a domain verified in Resend. */
  EARLY_ACCESS_FROM?: string;
  /** The mailbox that receives requests. */
  EARLY_ACCESS_TO?: string;
  /** Cloudflare's rate limiting binding: how many requests the form accepts a minute. */
  EARLY_ACCESS_LIMIT?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

const PATH = '/api/early-access';
const FROM = 'Kirbege website <website@kirbege.com>';
const TO = 'support@kirbege.com';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INTERESTS: Record<string, string> = { hosted: 'The hosted hub', migration: 'A migration check', both: 'The hosted hub and a migration check' };
/** The form sends about 150 bytes; anything much larger is not the form. */
const MAX_BODY = 2000;

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

/** The request's body as text, or null once it passes `max` bytes (the rest is not read). */
async function readUpTo(request: Request, max: number): Promise<string | null> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel(); return null; }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.byteLength; }
  return new TextDecoder().decode(all);
}

export async function earlyAccess(request: Request, env: Env, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (request.method === 'GET' || request.method === 'HEAD') return json(200, { open: Boolean(env.RESEND_API_KEY) });
  if (request.method !== 'POST') return json(405, { error: 'Use POST.' });

  // Only the site's own pages may post: a browser sends Origin with every POST, and another site's would differ.
  if (request.headers.get('Origin') !== new URL(request.url).origin) return json(403, { error: 'Send this from the pricing page.' });
  if (!env.RESEND_API_KEY) return json(503, { error: 'The form is not connected yet. Email support@kirbege.com instead.' });

  // Refused by its stated size before any of it is read, and read no further than the limit when the size is not
  // stated or not true: the whole body was read into memory first, however large, and only then measured.
  if (Number(request.headers.get('Content-Length') ?? 0) > MAX_BODY) return json(413, { error: 'That request is too large.' });
  const text = await readUpTo(request, MAX_BODY);
  if (text === null) return json(413, { error: 'That request is too large.' });
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    body = parsed as Record<string, unknown>;
  } catch {
    return json(400, { error: 'Send JSON with an email address.' });
  }

  // A field people cannot see. A program that fills in every field has filled it: answer as if it worked, send nothing.
  if (typeof body.website === 'string' && body.website !== '') return json(200, { ok: true });

  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (email.length > 254 || !EMAIL.test(email)) return json(400, { error: 'Enter an email address like you@company.com.' });
  // Its own keys only: `in` is also true of "constructor" and "toString", whose values are not text.
  const interest = typeof body.interest === 'string' && Object.hasOwn(INTERESTS, body.interest) ? body.interest : 'hosted';
  const source = typeof body.source === 'string' ? body.source.replace(/[^A-Za-z0-9/_#-]/g, '').slice(0, 80) : '';

  // One shared count, not one per visitor: the limit caps how much mail the form can send, whoever is sending.
  if (env.EARLY_ACCESS_LIMIT && !(await env.EARLY_ACCESS_LIMIT.limit({ key: 'early-access' })).success) {
    return json(429, { error: 'Too many requests just now. Try again in a minute, or email support@kirbege.com.' });
  }

  let sent: Response;
  try {
    sent = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.EARLY_ACCESS_FROM || FROM,
        to: [env.EARLY_ACCESS_TO || TO],
        reply_to: email,
        subject: 'Early access request',
        text: `Early access request from the website\n\nEmail: ${email}\nInterested in: ${INTERESTS[interest]}\nForm: ${source || 'not given'}\n\nReply to this message to answer them.\n`,
      }),
    });
  } catch {
    console.error('early-access: the mail service did not answer');
    return json(502, { error: 'That did not go through. Email support@kirbege.com instead.' });
  }
  if (sent.status >= 300) {
    // The status only: the answer's body can repeat the address that was sent.
    console.error(`early-access: the mail service answered HTTP ${sent.status}`);
    return json(502, { error: 'That did not go through. Email support@kirbege.com instead.' });
  }
  return json(200, { ok: true });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === PATH) return earlyAccess(request, env);
    if (pathname.startsWith('/api/')) return json(404, { error: 'Not found.' });
    return env.ASSETS.fetch(request);
  },
};
