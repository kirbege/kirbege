/**
 * Evidence packs kept in the hub (migration 021): uploaded by the CLI only with --upload-evidence, one per run and
 * customer, checked against the hash the pack states, and never changed afterwards. Reading one is audited, since a
 * pack holds a customer's usage events.
 */
import type { Tx } from './db.js';
import { sha256, uuid } from './crypto.js';
import { audit, HubError, limitsFor, type Actor } from './orgs.js';

/** A pack's Markdown and events CSV together, at most. */
export const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;
/** Packs per run: a run with more customers stores the first ones and refuses the rest. */
export const MAX_PACKS_PER_RUN = 1000;

export interface EvidenceUpload { customer: string; markdown: string; eventsCsv: string; eventsSha256: string }

export interface EvidenceRow {
  id: string; run_id: string; customer: string; period_start: Date; period_end: Date;
  events_sha256: string; markdown_sha256: string; bytes: number; uploaded_at: Date;
}

export function parseEvidenceUpload(body: unknown): EvidenceUpload {
  const b = body as Partial<Record<keyof EvidenceUpload, unknown>> | null;
  if (!b || typeof b !== 'object') throw new HubError('Send a JSON object: customer, markdown, eventsCsv, eventsSha256');
  const { customer, markdown, eventsCsv, eventsSha256 } = b;
  if (typeof customer !== 'string' || customer.length < 1 || customer.length > 200) throw new HubError('customer: 1 to 200 characters');
  if (typeof markdown !== 'string' || markdown.length === 0) throw new HubError('markdown: the pack\'s Markdown');
  if (typeof eventsCsv !== 'string') throw new HubError('eventsCsv: the pack\'s events CSV');
  if (typeof eventsSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(eventsSha256)) throw new HubError('eventsSha256: 64 lowercase hex characters');
  return { customer, markdown, eventsCsv, eventsSha256 };
}

/**
 * Stores a pack for a run. The CSV must hash to the stated SHA-256, and the Markdown must name that hash (core's
 * buildEvidencePack writes it), so the two files are known to belong together. The customer must be in the run.
 * Storing the same customer for the same run again keeps the first pack.
 */
export async function storeEvidence(tx: Tx, orgId: string, projectId: string, runId: string, actor: Actor, p: EvidenceUpload): Promise<{ id: string; duplicate: boolean }> {
  if (!/^[0-9a-f-]{36}$/.test(runId)) throw new HubError('Unknown run', 404);
  const bytes = Buffer.byteLength(p.markdown) + Buffer.byteLength(p.eventsCsv);
  if (bytes > MAX_EVIDENCE_BYTES) throw new HubError(`An evidence pack is at most ${MAX_EVIDENCE_BYTES / 1024 / 1024} MB`, 413);
  if (sha256(p.eventsCsv) !== p.eventsSha256) throw new HubError('The events CSV does not match eventsSha256: the pack was changed or cut short');
  if (!p.markdown.includes(p.eventsSha256)) throw new HubError('The Markdown does not name the events CSV\'s SHA-256: these two files are not from the same pack');
  const [run] = await tx.query<{ period_start: Date; period_end: Date; known: boolean }>(
    `select period_start, period_end, exists (select 1 from jsonb_array_elements(customers) c where c->>'customer' = $3) as known
     from runs where project_id = $1 and id = $2`, [projectId, runId, p.customer]);
  if (!run) throw new HubError('Unknown run', 404);
  if (!run.known) throw new HubError('This customer is not in the run');
  const [existing] = await tx.query<{ id: string }>('select id from evidence_packs where run_id = $1 and customer = $2', [runId, p.customer]);
  if (existing) return { id: existing.id, duplicate: true };
  const [{ n }] = await tx.query<{ n: number }>('select count(*)::int as n from evidence_packs where run_id = $1', [runId]) as [{ n: number }];
  if (n >= MAX_PACKS_PER_RUN) throw new HubError(`A run keeps at most ${MAX_PACKS_PER_RUN} evidence packs`, 413);
  // The organization's evidence storage: packs already kept plus this one, against the plan.
  const [org] = await tx.query<{ plan: string; used: string | number }>('select o.plan, (select coalesce(sum(bytes), 0) from evidence_packs) as used from organizations o');
  const allowed = limitsFor(org?.plan ?? 'trial').evidenceBytes;
  if (Number(org?.used ?? 0) + bytes > allowed) {
    throw new HubError(`Evidence storage is full: your plan keeps ${Math.round(allowed / 1024 ** 2)} MB of evidence packs. Older packs are deleted with their runs at the retention limit`, 413);
  }
  const id = uuid();
  await tx.query(
    `insert into evidence_packs (id, org_id, project_id, run_id, customer, period_start, period_end, markdown, events_csv, events_sha256, markdown_sha256, bytes)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [id, orgId, projectId, runId, p.customer, run.period_start, run.period_end, p.markdown, p.eventsCsv, p.eventsSha256, sha256(p.markdown), bytes],
  );
  await audit(tx, orgId, actor, 'evidence.stored', id, { run: runId, events_sha256: p.eventsSha256, bytes });
  return { id, duplicate: false };
}

const COLUMNS = 'id, run_id, customer, period_start, period_end, events_sha256, markdown_sha256, bytes, uploaded_at';

/** A customer's packs, newest period first; only the latest pack per period (a later run's pack supersedes). */
export async function evidenceFor(tx: Tx, projectId: string, customer: string): Promise<EvidenceRow[]> {
  return tx.query<EvidenceRow>(
    `select distinct on (period_start, period_end) ${COLUMNS} from evidence_packs where project_id = $1 and customer = $2
     order by period_start desc, period_end desc, uploaded_at desc limit 60`, [projectId, customer]);
}

/** The latest pack for a customer and period, if any. */
export async function evidenceForPeriod(tx: Tx, projectId: string, customer: string, start: Date, end: Date): Promise<EvidenceRow | null> {
  return (await tx.query<EvidenceRow>(
    `select ${COLUMNS} from evidence_packs where project_id = $1 and customer = $2 and period_start = $3 and period_end = $4 order by uploaded_at desc limit 1`,
    [projectId, customer, start, end]))[0] ?? null;
}


/** One pack with its contents; reading it is audited. The stored hashes are checked again on the way out. */
export async function readEvidence(tx: Tx, orgId: string, projectId: string, id: string, actor: Actor, part: 'page' | 'markdown' | 'csv'): Promise<EvidenceRow & { markdown: string; events_csv: string; intact: boolean }> {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new HubError('No such evidence pack', 404);
  const [row] = await tx.query<EvidenceRow & { markdown: string; events_csv: string }>(`select ${COLUMNS}, markdown, events_csv from evidence_packs where project_id = $1 and id = $2`, [projectId, id]);
  if (!row) throw new HubError('No such evidence pack', 404);
  const intact = sha256(row.events_csv) === row.events_sha256 && sha256(row.markdown) === row.markdown_sha256;
  await audit(tx, orgId, actor, part === 'page' ? 'evidence.viewed' : 'evidence.downloaded', id, { part, customer: row.customer });
  return { ...row, intact };
}
