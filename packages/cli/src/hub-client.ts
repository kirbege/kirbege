/** The CLI side of the hub: where to upload, and requests that never show the token. */
import { VERSION, type Io } from './io.js';
import { boundedFetch } from '@kirbege/core';

/** A report can be 10 MB over a slow link: two minutes for the upload and its answer, then the run fails clearly. */
const hubFetch = boundedFetch(120_000);

export type HubFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect?: 'manual' }) => Promise<{ status: number; text: () => Promise<string> }>;

export class HubUploadError extends Error {
  override name = 'HubUploadError';
}

/**
 * Where the hub token comes from: KIRBEGE_HUB_TOKEN, or, with none set, the CI's own identity (no stored token):
 * GitHub Actions hands a job an ID token when the workflow has `permissions: id-token: write`; GitLab CI when the job
 * declares `id_tokens: KIRBEGE_ID_TOKEN: aud: <hub address>`. The hub exchanges it (POST /api/v1/ci/token) for a
 * project token that lasts 30 minutes, if a trust rule of the project in KIRBEGE_HUB_PROJECT names this
 * repository. The project is always sent: the job says where it uploads, so a rule another organization wrote for
 * the same repository can never receive the report.
 */
export type HubCredential = { kind: 'token'; token: string } | { kind: 'github'; requestUrl: string; requestToken: string; project: string } | { kind: 'gitlab'; idToken: string; project: string };
export interface HubTarget { url: string; credential: HubCredential; /** The token in use once known (exchanged once, on the first request). */ token?: string }

/** The hub to upload to: https only, except a local development hub. The token never appears in output. */
export function hubTarget(urlOpt: string | undefined, env: Record<string, string | undefined>): HubTarget {
  const raw = urlOpt ?? env.KIRBEGE_HUB_URL;
  if (!raw) throw new HubUploadError('--upload needs the hub address: --hub-url or KIRBEGE_HUB_URL');
  let u: URL;
  try { u = new URL(raw); } catch { throw new HubUploadError('the hub address is not a URL (--hub-url or KIRBEGE_HUB_URL)'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw new HubUploadError('the hub address must use https (plain http is allowed only for localhost)');
  const url = u.origin + u.pathname.replace(/\/$/, '');
  const token = env.KIRBEGE_HUB_TOKEN?.trim();
  if (token) {
    if (!/^kbk_[0-9A-Za-z]{43}$/.test(token)) throw new HubUploadError('KIRBEGE_HUB_TOKEN is not a hub API token (kbk_...)');
    return { url, credential: { kind: 'token', token }, token };
  }
  const github = env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ? { requestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL, requestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN } : undefined;
  const idToken = env.KIRBEGE_ID_TOKEN?.trim();
  if (!github && !idToken) throw new HubUploadError('--upload needs a hub token: set KIRBEGE_HUB_TOKEN (kbk_...), or upload from CI without one (GitHub Actions: permissions id-token: write; GitLab CI: id_tokens KIRBEGE_ID_TOKEN; and KIRBEGE_HUB_PROJECT) after trusting the repository in the hub\'s Settings → API access');
  // A GitHub job may hold an ID token for another reason (a cloud sign-in), so this names both ways in.
  const project = env.KIRBEGE_HUB_PROJECT?.trim().toLowerCase();
  if (!project) throw new HubUploadError('--upload needs a hub token: set KIRBEGE_HUB_TOKEN (kbk_...), or, to upload from this CI job without one, set KIRBEGE_HUB_PROJECT to the project id shown with the trust rule in the hub\'s Settings → API access');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(project)) throw new HubUploadError('KIRBEGE_HUB_PROJECT is not a project id: copy it from the trust rule in the hub\'s Settings → API access');
  if (github) return { url, credential: { kind: 'github', ...github, project } };
  return { url, credential: { kind: 'gitlab', idToken: idToken!, project } };
}

/** The hub token for this run: the stored one, or one exchanged for the CI's ID token (once per run). */
async function tokenFor(io: Io, target: HubTarget): Promise<string> {
  if (target.token) return target.token;
  const c = target.credential;
  const f: HubFetch = io.hubFetch ?? hubFetch;
  const audience = new URL(target.url).origin;
  let idToken: string;
  if (c.kind === 'github') {
    let res;
    const u = new URL(c.requestUrl);
    u.searchParams.set('audience', audience);
    try {
      res = await f(u.toString(), { method: 'GET', headers: { Authorization: `Bearer ${c.requestToken}`, Accept: 'application/json' } });
    } catch (err) {
      throw new HubUploadError(`could not get an ID token from GitHub Actions: ${redactSecrets((err as Error).message)}`);
    }
    let value: unknown;
    try { value = res.status === 200 ? (JSON.parse(await res.text()) as { value?: unknown }).value : undefined; } catch { value = undefined; }
    if (typeof value !== 'string') throw new HubUploadError(`GitHub Actions gave no ID token (HTTP ${res.status}): does the workflow have "permissions: id-token: write"?`);
    idToken = value;
  } else if (c.kind === 'gitlab') {
    idToken = c.idToken;
  } else {
    return c.token;
  }
  const body = JSON.stringify({ id_token: idToken, project: c.project });
  const answer = await send(io, target.url, 'POST', '/api/v1/ci/token', { 'X-Kirbege-CLI': VERSION, Accept: 'application/json', 'Content-Type': 'application/json' }, body, [idToken]) as { token?: unknown };
  if (typeof answer.token !== 'string' || !/^kbk_[0-9A-Za-z]{43}$/.test(answer.token)) throw new HubUploadError('the hub gave no token for this CI job');
  target.token = answer.token;
  return answer.token;
}

/** Removes anything shaped like a provider key or hub token before an error message leaves the machine. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(sk|rk|pk)_(test|live)_[A-Za-z0-9]+/g, '$1_$2_[REDACTED]')
    // The hub's own secrets: API tokens (kbk_), sign-in links (kbl_), sessions (kbs_), device ids (kbd_) and Stripe
    // connection states (kbst_). The pattern read "mt[kls]_", the prefixes from before the product was renamed, so
    // none of today's tokens matched it.
    .replace(/\bkb(?:k|l|s|d|st)_[0-9A-Za-z]{20,}/g, '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    // Local paths say nothing the hub needs: keep the file name only.
    .replace(/(?:[A-Za-z]:)?(?:[\\/][^\s\\/:'"]+)+[\\/]([^\s\\/:'"]+)/g, '…/$1');
}

export async function hubRequest(io: Io, target: HubTarget, method: 'GET' | 'POST', path: string, body?: string): Promise<unknown> {
  const token = await tokenFor(io, target);
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'X-Kirbege-CLI': VERSION, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return send(io, target.url, method, path, headers, body, [token]);
}

/**
 * Sends a drill's scorecard (core drillScorecard: verdicts and totals, no customer, event or recording) to the hub
 * the user configured. Like every upload here it goes to that hub only, never to a billing provider.
 */
export async function uploadDrillScorecard(io: Io, target: HubTarget, scorecard: unknown): Promise<{ id: string; url: string; duplicate: boolean }> {
  return await hubRequest(io, target, 'POST', '/api/v1/drills', JSON.stringify(scorecard)) as { id: string; url: string; duplicate: boolean };
}

/**
 * One request to the hub. A redirect is refused, not followed: it would carry the report, or the CI's ID token, to an
 * address nobody configured, and hubTarget checked https only on the one that was.
 */
async function send(io: Io, url: string, method: 'GET' | 'POST', path: string, headers: Record<string, string>, body: string | undefined, secrets: string[]): Promise<unknown> {
  const f: HubFetch = io.hubFetch ?? hubFetch;
  let res;
  try {
    res = await f(`${url}${path}`, { method, headers, redirect: 'manual', ...(body === undefined ? {} : { body }) });
  } catch (err) {
    let message = (err as Error).message;
    for (const s of secrets) message = message.split(s).join('[REDACTED]');
    throw new HubUploadError(`could not reach the hub: ${message}`);
  }
  if (res.status >= 300 && res.status < 400) throw new HubUploadError(`the hub's address answered with a redirect (HTTP ${res.status}), which Kirbege does not follow: what it sends goes only to the address you gave. Set --hub-url or KIRBEGE_HUB_URL to the address the hub itself answers on`);
  const text = await res.text();
  let json: unknown;
  try { json = JSON.parse(text); } catch { throw new HubUploadError(`the hub answered HTTP ${res.status} without JSON`); }
  if (res.status >= 300) throw new HubUploadError(`the hub refused the request (HTTP ${res.status}): ${String((json as { error?: string }).error ?? '').slice(0, 500)}`);
  return json;
}
