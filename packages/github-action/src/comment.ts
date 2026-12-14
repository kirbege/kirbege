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

export async function findComment(t: CommentTarget, fetchFn: FetchLike): Promise<number | null> {
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetchFn(`${t.apiUrl}/repos/${t.repository}/issues/${t.issueNumber}/comments?per_page=100&page=${page}`, {
      method: 'GET',
      headers: headers(t.token),
    });
    if (!res.ok) throw new Error(`listing comments failed: HTTP ${res.status} ${await res.text()}`);
    const items = (await res.json()) as { id: number; body?: string }[];
    const hit = items.find((c) => c.body?.includes(t.marker));
    if (hit) return hit.id;
    if (items.length < 100) return null;
  }
  return null;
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
