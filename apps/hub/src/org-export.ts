/**
 * An organization's whole export (Settings → Data), written as a stream of JSON text.
 *
 * The export was built as one object in memory, every table read whole in one transaction, and then turned into one
 * string: for an organization with years of findings that is several copies of everything it has, held at once, for
 * each download. Here the small parts (the organization, its members, projects, tokens and channels) are read
 * first, and each large table is then read a page at a time, in its own short transaction, and written as it is
 * read. Memory stays at one page whatever the organization holds.
 *
 * Pages follow a key (the columns in `keys`, in that order), never an offset, so a row added or removed while the
 * export runs cannot shift the pages and repeat or skip a row. A key is passed back as the text Postgres gave, since
 * a JavaScript Date keeps milliseconds and a timestamp has microseconds: two rows a fraction of a millisecond apart
 * would otherwise be the same key.
 *
 * Secrets are never selected: token hashes, encrypted webhooks and keys stay in the database (a test reads the
 * export for them).
 */
import { CONFIDENCE_MEANING, DIAGNOSTIC_NOTICE } from '@kirbege/core';
import type { Db } from './db.js';
import { checkAuditChain } from './orgs.js';

interface Section {
  /** The property of the export this table is written under. */
  name: string;
  select: string;
  from: string;
  /** What the rows are ordered and paged by: unique together. `cast` is the Postgres type the key's text is read back as. */
  keys: { expr: string; cast: string }[];
  /** Rows per page: fewer where a row is large (a run carries every customer of its period). */
  page: number;
}

const SECTIONS: Section[] = [
  { name: 'runs', select: 'r.*', from: 'runs r', keys: [{ expr: 'r.uploaded_at', cast: 'timestamptz' }, { expr: 'r.id', cast: 'uuid' }], page: 50 },
  { name: 'discrepancies', select: 'd.*', from: 'discrepancies d', keys: [{ expr: 'd.project_id', cast: 'uuid' }, { expr: 'd.id', cast: 'text' }], page: 1000 },
  // Evidence packs by reference and hash; their files download one by one from each pack's page.
  {
    name: 'evidencePacks', select: 'e.id, e.project_id, e.run_id, e.customer, e.period_start, e.period_end, e.events_sha256, e.markdown_sha256, e.bytes, e.uploaded_at', from: 'evidence_packs e',
    keys: [{ expr: 'e.project_id', cast: 'uuid' }, { expr: 'e.uploaded_at', cast: 'timestamptz' }, { expr: 'e.id', cast: 'uuid' }], page: 1000,
  },
  {
    name: 'findingComments', select: 'c.project_id, c.discrepancy_id, u.email, c.body, c.created_at', from: 'finding_comments c left join users u on u.id = c.user_id',
    keys: [{ expr: 'c.created_at', cast: 'timestamptz' }, { expr: 'c.id', cast: 'uuid' }], page: 1000,
  },
  { name: 'runFindings', select: 'f.run_id, f.discrepancy_id, f.confidence, f.impact_minor, f.below_minor_unit, f.is_new', from: 'run_findings f', keys: [{ expr: 'f.run_id', cast: 'uuid' }, { expr: 'f.discrepancy_id', cast: 'text' }], page: 5000 },
  { name: 'runFailures', select: 'x.*', from: 'run_failures x', keys: [{ expr: 'x.reported_at', cast: 'timestamptz' }, { expr: 'x.id', cast: 'uuid' }], page: 1000 },
  {
    name: 'drillRuns', select: 'g.id, g.project_id, g.period_start, g.period_end, g.provider, g.commit_sha, g.ref_name, g.scenarios, g.differing, g.not_run, g.ledger_differs, g.scorecard, g.cli_version, g.generated_at, g.uploaded_at',
    from: 'drill_runs g', keys: [{ expr: 'g.uploaded_at', cast: 'timestamptz' }, { expr: 'g.id', cast: 'uuid' }], page: 50,
  },
  {
    name: 'usageAnomalies', select: 'a.*', from: 'usage_anomalies a',
    keys: [{ expr: 'a.detected_at', cast: 'timestamptz' }, { expr: 'a.project_id', cast: 'uuid' }, { expr: 'a.period_start', cast: 'timestamptz' }, { expr: 'a.period_end', cast: 'timestamptz' }, { expr: 'a.customer', cast: 'text' }, { expr: 'a.kind', cast: 'text' }],
    page: 1000,
  },
  {
    name: 'periodSignoffs', select: 's.project_id, s.period_start, s.period_end, s.currency, u.email as signed_by, s.signed_at, s.note, s.snapshot', from: 'period_signoffs s left join users u on u.id = s.signed_by',
    keys: [{ expr: 's.signed_at', cast: 'timestamptz' }, { expr: 's.id', cast: 'uuid' }], page: 200,
  },
  { name: 'auditLog', select: 'l.id, l.at, l.actor_type, l.actor_id, l.action, l.target, l.detail, l.prev_hash, l.hash', from: 'audit_log l', keys: [{ expr: 'l.id', cast: 'bigint' }], page: 5000 },
];

/** A page's statement: the rows after the key given (or the first page), with each key column also returned as text. */
function pageSql(s: Section, after: boolean): string {
  const order = s.keys.map((k) => k.expr).join(', ');
  const keyText = s.keys.map((k, i) => `(${k.expr})::text as "__k${i}"`).join(', ');
  const where = after ? `where (${order}) > (${s.keys.map((k, i) => `$${i + 1}::${k.cast}`).join(', ')})` : '';
  return `select ${s.select}, ${keyText} from ${s.from} ${where} order by ${order} limit ${s.page}`;
}

const json = (v: unknown, indent?: number) => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x), indent);

/** The export, piece by piece: together one JSON document. Every read is the organization's own (db.tenant). */
export async function* organizationExport(db: Db, orgId: string, userId: string, now: Date): AsyncGenerator<string> {
  const head = await db.tenant(orgId, async (tx) => ({
    exportedAt: now.toISOString(),
    generatedBy: 'Kirbege hub',
    scope: 'Everything this organization holds in the hub, except evidence pack files (listed by hash) and secrets (never exported)',
    notice: DIAGNOSTIC_NOTICE,
    confidenceMeaning: CONFIDENCE_MEANING,
    organization: (await tx.query('select id, name, plan, retention_days, created_at from organizations'))[0],
    members: await tx.query('select u.email, m.role, m.access_until, m.alerts, m.alert_min_amount, m.alert_min_confidence, m.created_at from memberships m join users u on u.id = m.user_id order by u.email'),
    projects: await tx.query('select id, name, slug, expected_every_hours, materiality_minor, materiality_currency, auto_accept_small, last_upload_at, created_at from projects order by created_at'),
    apiTokens: await tx.query('select name, prefix, created_at, last_used_at, revoked_at from api_tokens order by created_at'),
    slackChannels: await tx.query('select name, target_hint, min_amount, min_confidence, created_at from notification_channels order by created_at'),
  }), userId);
  // The opening object, without its closing brace: the tables follow as further properties.
  const opening = json(head, 2);
  yield opening.slice(0, opening.lastIndexOf('\n}'));

  for (const s of SECTIONS) {
    yield `,\n  ${JSON.stringify(s.name)}: [`;
    let after: string[] | null = null;
    let any = false;
    for (;;) {
      const rows: Record<string, unknown>[] = await db.tenant(orgId, (tx) => tx.query<Record<string, unknown>>(pageSql(s, after !== null), after ?? []), userId);
      if (rows.length === 0) break;
      let chunk = '';
      for (const r of rows) {
        after = s.keys.map((_, i) => String(r[`__k${i}`]));
        for (let i = 0; i < s.keys.length; i++) delete r[`__k${i}`];
        chunk += `${any ? ',' : ''}\n    ${json(r)}`;
        any = true;
      }
      yield chunk;
      if (rows.length < s.page) break;
    }
    yield any ? '\n  ]' : ']';
  }

  // Last, the chain checked from its first entry: what the exported audit log should verify to.
  const chain = await db.tenant(orgId, (tx) => checkAuditChain(tx, orgId, true), userId);
  yield `,\n  "auditChain": ${json(chain)}\n}\n`;
}

/** A response body from the pieces: nothing is read from the database before the client takes the piece before it. */
export function streamOf(pieces: AsyncGenerator<string>): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    pull: async (ctrl) => {
      const { value, done } = await pieces.next();
      if (done) ctrl.close();
      else ctrl.enqueue(enc.encode(value));
    },
    cancel: async () => { await pieces.return(undefined); },
  });
}
