/** Create or update a single Kirbege comment on a pull request via the GitHub REST API. */
export interface CommentTarget {
  apiUrl: string;
  repository: string; // owner/name
  issueNumber: number;
  token: string;
  marker: string;
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

const MAX_BODY = 65_000; // GitHub limit is 65,536 characters
const MAX_PAGES = 10;

interface Listed { id: number; body?: string | null; user?: { id: number; type?: string } | null }

/**
 * The comment this action wrote earlier, to update. The marker alone does not make a comment ours: anyone who can
 * comment can post it first, and would then own, and could rewrite, the comment the report lands in. So its author
 * must be a bot (the workflow's own token and GitHub Apps comment as one; a person cannot) or, for a personal access
 * token, the account the token belongs to.
 */
export async function findComment(t: CommentTarget, fetchFn: FetchLike): Promise<number | null> {
  let self: number | null | undefined; // asked for once, and only when a person's comment starts with the marker
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetchFn(`${t.apiUrl}/repos/${t.repository}/issues/${t.issueNumber}/comments?per_page=100&page=${page}`, {
      method: 'GET',
      headers: headers(t.token),
    });
    if (!res.ok) throw new Error(`listing comments failed: HTTP ${res.status} ${await res.text()}`);
    const items = (await res.json()) as Listed[];
    for (const c of items) {
      if (!c.body?.startsWith(t.marker) || !c.user) continue;
      if (c.user.type === 'Bot') return c.id;
      if (self === undefined) self = await tokenOwner(t, fetchFn);
      if (self !== null && c.user.id === self) return c.id;
    }
    if (items.length < 100) return null;
  }
  return null;
}

/** The account a personal access token belongs to; null for a workflow's or an app's token, which GitHub refuses here. */
async function tokenOwner(t: CommentTarget, fetchFn: FetchLike): Promise<number | null> {
  const res = await fetchFn(`${t.apiUrl}/user`, { method: 'GET', headers: headers(t.token) });
  if (res.status === 401 || res.status === 403 || res.status === 404) return null;
  if (!res.ok) throw new Error(`reading the token's account failed: HTTP ${res.status}`);
  const { id } = (await res.json()) as { id?: unknown };
  return typeof id === 'number' ? id : null;
}

export async function upsertComment(
  t: CommentTarget,
  body: string,
  fetchFn: FetchLike,
  opts: { createIfMissing: boolean },
): Promise<'created' | 'updated' | 'skipped'> {
  const full = truncate(`${t.marker}\n${body}`);
  const existing = await findComment(t, fetchFn);
  if (existing === null && !opts.createIfMissing) return 'skipped';
  const url = existing === null
    ? `${t.apiUrl}/repos/${t.repository}/issues/${t.issueNumber}/comments`
    : `${t.apiUrl}/repos/${t.repository}/issues/comments/${existing}`;
  const res = await fetchFn(url, { method: existing === null ? 'POST' : 'PATCH', headers: headers(t.token), body: JSON.stringify({ body: full }) });
  if (!res.ok) throw new Error(`${existing === null ? 'creating' : 'updating'} comment failed: HTTP ${res.status} ${await res.text()}`);
  return existing === null ? 'created' : 'updated';
}

function headers(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
    'User-Agent': 'kirbege-action',
  };
}

function truncate(body: string): string {
  if (body.length <= MAX_BODY) return body;
  return `${body.slice(0, MAX_BODY - 200)}\n\n…report truncated; see the job summary for the full report.\n`;
}
