/** Month-end close: a period's numbers for finance, the CSV, sign-off and second approval. */
import { type Context } from 'hono';
import { ROLE_RANK } from '../auth.js';
import { HubError } from '../orgs.js';
import { pendingCount } from '../queries.js';
import { approvePeriod, closeCsv, closePeriods, closeSummary, hasScans, parsePeriod, signOffPeriod, type PeriodKey } from '../close.js';
import { closePage } from '../views/close.js';
import { type HubContext, type Env } from './shared.js';
import { csvWithPreamble } from '../exports.js';
import { otherCurrenciesText } from '../totals.js';

export function registerCloseRoutes(h: HubContext): void {
  const { app, db, now, csrfFor, page, projectAccess, materialityOf } = h;
  // Month-end close: one billing period's numbers for finance, and the sign-off.
  const renderClose = async (c: Context<Env>, periodText: string | undefined, error?: string) => {
    const a = await projectAccess(c);
    const at = now();
    const { summary, periods, requireSecond, pending, scans } = await db.tenant(a.m.orgId, async (tx) => {
      const periods = await closePeriods(tx, a.project.id);
      const requireSecond = (await tx.query<{ r: boolean }>('select require_second_approval as r from organizations'))[0]?.r ?? false;
      const asked = parsePeriod(periodText);
      const chosen: PeriodKey | null = asked ?? (periods[0] ? { start: periods[0].period_start, end: periods[0].period_end } : null);
      return { periods, requireSecond, scans: await hasScans(tx, a.project.id), summary: chosen ? await closeSummary(tx, a.project.id, chosen, at, materialityOf(a.project)) : null, pending: chosen ? await pendingCount(tx, a.project.id, chosen) : 0 };
    }, a.user.userId);
    if (periodText && !summary) throw new HubError('No reconciliation for this period', 404);
    return page(c, a.ctx('Close', 'close'), closePage(a.base, summary, periods, {
      csrf: csrfFor(c.get('session')!), canSign: ROLE_RANK[a.m.role] >= ROLE_RANK.member, now: at, materialitySet: materialityOf(a.project).minor > 0, requireSecond, meId: a.user.userId, pendingDecisions: pending, scans, ...(error ? { error } : {}),
    }), error ? 400 : 200);
  };

  app.get('/o/:org/p/:project/close', (c) => renderClose(c, c.req.query('period')));

  app.get('/o/:org/p/:project/close.csv', async (c) => {
    const a = await projectAccess(c);
    const p = parsePeriod(c.req.query('period'));
    if (!p) throw new HubError('Choose a period', 400);
    const s = await db.tenant(a.m.orgId, (tx) => closeSummary(tx, a.project.id, p, now(), materialityOf(a.project)), a.user.userId);
    if (!s) throw new HubError('No reconciliation for this period', 404);
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="close-${a.project.slug}-${p.start.toISOString().slice(0, 10)}.csv"`);
    return c.body(csvWithPreamble(c, closeCsv(s), { orgId: a.m.orgId, project: a.project, generatedAt: now(), scope: [
      `Billing period ${p.start.toISOString()} to ${p.end.toISOString()}; amounts in ${s.currency.toUpperCase()}`,
      ...(s.others.length ? [`Open in other currencies, and not in these amounts: ${otherCurrenciesText(s.others)}`] : []),
      'expected = what your records priced; invoiced = what the provider invoiced, as of the latest run for the period',
    ] }));
  });

  app.post('/o/:org/p/:project/close/sign-off', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    const periodText = String(body.period ?? '');
    const p = parsePeriod(periodText);
    if (!p) throw new HubError('Choose a period', 400);
    try {
      await db.tenant(a.m.orgId, async (tx) => {
        const requireSecond = (await tx.query<{ r: boolean }>('select require_second_approval as r from organizations'))[0]?.r ?? false;
        await signOffPeriod(tx, a.m.orgId, a.project.id, a.user.userId, p, String(body.note ?? ''), now(), materialityOf(a.project), requireSecond);
      }, a.user.userId);
    } catch (err) {
      if (err instanceof HubError && (err.status === 400 || err.status === 409)) return renderClose(c, periodText, err.message);
      throw err;
    }
    return c.redirect(`${a.base}/close?period=${encodeURIComponent(periodText)}`, 303);
  });

  // Second approval: a different member approves a prepared sign-off, on the same numbers.
  app.post('/o/:org/p/:project/close/approve', async (c) => {
    const a = await projectAccess(c, 'member');
    const body = await c.req.parseBody();
    const periodText = String(body.period ?? '');
    const p = parsePeriod(periodText);
    if (!p) throw new HubError('Choose a period', 400);
    const id = String(body.signoff ?? '');
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new HubError('Unknown sign-off', 400);
    try {
      await db.tenant(a.m.orgId, (tx) => approvePeriod(tx, a.m.orgId, a.project.id, a.user.userId, p, id, String(body.note ?? ''), now(), materialityOf(a.project)), a.user.userId);
    } catch (err) {
      if (err instanceof HubError && (err.status === 400 || err.status === 409)) return renderClose(c, periodText, err.message);
      throw err;
    }
    return c.redirect(`${a.base}/close?period=${encodeURIComponent(periodText)}`, 303);
  });

}
