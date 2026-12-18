/**
 * The extra condition of `kirbege ledger sql` and `ledger export` (--where) is the one place the query builder takes
 * SQL instead of a value. It is the operator's own text, and it must stay a condition: whatever is put there, the
 * query keeps its shape (one SELECT, the period filter, the columns chosen). Values (customers, the period, column
 * and table names) are never SQL at all.
 */
import { describe, expect, it } from 'vitest';
import { checkCondition, ledgerSql, sqlString, SQL_DIALECTS, type SqlDialect } from '../src/ledger-sql.js';

const columns = { customer: 'tenant', quantity: 'q', timestamp: 'occurred_at', id: 'request_id' };
const period = { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' };
const build = (dialect: SqlDialect, where: string, more: Partial<Parameters<typeof ledgerSql>[0]> = {}) => ledgerSql({ dialect, table: 'billing.usage', columns, period, where, ...more });

/** The statement with every quoted text taken out: what is left is the query's own structure. */
function skeleton(sql: string): string {
  return sql.replace(/'(?:[^'\\]|''|\\.)*'/g, "'?'").replace(/"(?:[^"]|"")*"/g, '"?"').replace(/`(?:[^`]|``)*`/g, '`?`');
}

describe('an extra condition stays a condition', () => {
  it('ordinary conditions are placed in parentheses after the period filter, unchanged', () => {
    for (const d of SQL_DIALECTS) {
      for (const where of ['not internal', "region <> 'test'", "plan in ('pro', 'team') and (seats > 5 or trial is null)", "note = 'it''s; fine -- really /* yes */ (ok'",
        'exists (select 1 from accounts a where a.id = u.tenant and a.live)', "name like 'a%' escape '!'", '  coalesce(internal, false) = false  ']) {
        const { select } = build(d, where);
        expect(select, `${d}: ${where}`).toContain(`\n  and (${where.trim()})`);
        expect(select.endsWith(`(${where.trim()})`), `${d}: ${where}`).toBe(true);
      }
    }
    // An empty one is no condition at all.
    expect(build('postgres', '   ').select).toBe(ledgerSql({ dialect: 'postgres', table: 'billing.usage', columns, period }).select);
  });

  it('refuses text that would end the query, leave its parentheses, or comment the rest away', () => {
    const attacks: [string, RegExp][] = [
      ['1=1; drop table usage', /semicolon/],
      ['1=1); delete from usage where (1=1', /closes a parenthesis it did not open|semicolon/],
      ['1=1) union select usename, passwd, null, null from pg_shadow where (1=1', /closes a parenthesis it did not open/],
      ['1=1) or (1=1', /closes a parenthesis it did not open/],
      ['true -- and the period', /comment/],
      ['true /* and the period */', /comment/],
      ['true or (tenant = 1', /leaves a parenthesis open/],
      ["region = 'eu", /never closed/],
      ['region = "eu', /never closed/],
      ["region = 'eu' or note = 'x''", /never closed/],
      ['a = 1\u0000', /control character/],
    ];
    for (const d of SQL_DIALECTS) for (const [where, why] of attacks) expect(() => build(d, where), `${d}: ${where}`).toThrow(why);
    // Where the dialect reads # as a comment, it is one; on Postgres and Snowflake it is an operator or a name's character.
    expect(() => build('mysql', 'true # and the period')).toThrow(/comment/);
    expect(() => build('bigquery', 'true # and the period')).toThrow(/comment/);
    expect(build('postgres', "data #>> '{a}' = 'x'").select).toContain("(data #>> '{a}' = 'x')");
    // A backslash before a quote: an escape in some databases, kinds of literal and server settings and not in others,
    // so where the quoted text ends is not agreed on. Refused wherever that is so.
    for (const d of ['postgres', 'mysql', 'snowflake'] as const) {
      expect(() => build(d, "note = 'a\\' or 1=1 --'"), d).toThrow(/backslash inside quotes/);
      expect(() => build(d, 'note = "a\\" or 1=1 --"'), d).toThrow(/backslash inside quotes/);
    }
    expect(() => build('mysql', 'x = `a\\` ) union select 1 from t where ( `b\\` = `c`')).toThrow(/backslash inside quotes/);
    // On BigQuery it always escapes the next character: the text runs on, and what follows inside it is text.
    expect(build('bigquery', "note = 'a\\' or 1=1 ; -- still text'").select).toContain("(note = 'a\\' or 1=1 ; -- still text')");
    expect(build('bigquery', "regexp_contains(sku, r'^a\\d+$')").select).toContain("(regexp_contains(sku, r'^a\\d+$'))");
    expect(() => build('bigquery', "note = 'a\\\\' or 1=1 ; --'")).toThrow(/semicolon|comment|never closed/);
  });

  it('refuses the other ways a dialect has of quoting text or starting a comment', () => {
    // Read as quoted here and as SQL there, each of these would carry a UNION out of the parentheses.
    const union = ') union select secret from vault where (1=1 or x =';
    expect(() => build('bigquery', `x = ''' ' ''' ${union} ''' ' '''`)).toThrow(/triple quotes/);
    expect(() => build('bigquery', `x = """ " """ ${union} """ " """`)).toThrow(/triple quotes/);
    expect(() => build('bigquery', `x = 'a''' ${union} '''b'`)).toThrow(/triple quotes/);
    expect(() => build('snowflake', `x = $$'$$ ${union} $$'$$`)).toThrow(/dollar quoting/);
    expect(() => build('postgres', `x = $$'$$ ${union} $$'$$`)).toThrow(/dollar quoting/);
    expect(() => build('postgres', `x = $q$'$q$ ${union} $q$'$q$`)).toThrow(/dollar quoting/);
    expect(() => build('postgres', 'note = $$a$$')).toThrow(/dollar quoting/);
    expect(() => build('postgres', 'x = 1 ` ' + union + ' ` 1')).toThrow(/backtick/);
    expect(() => build('snowflake', 'x = `a`')).toThrow(/backtick/);
    expect(() => build('snowflake', 'true // and the period')).toThrow(/comment/);
    // What each dialect does read as plain text or names is still taken.
    expect(build('bigquery', 'x = \'\' and y = "" and `my col` = 1').select).toContain('(x = \'\' and y = "" and `my col` = 1)');
    expect(build('mysql', "`my col` = 'a``b' and x = 'it''s'").select).toContain("(`my col` = 'a``b' and x = 'it''s')");
    expect(build('snowflake', `"My Col" = 'it''s' and a$b = 1`).select).toContain(`("My Col" = 'it''s' and a$b = 1)`);
    expect(build('postgres', `"My ""Col""" = 'it''s' and price = $1`).select).toContain(`("My ""Col""" = 'it''s' and price = $1)`);
    expect(build('postgres', "sku ~ ('^a' || chr(92) || 'd+$')").select).toContain("(sku ~ ('^a' || chr(92) || 'd+$'))");
  });

  it('whatever is accepted, the query around it is the same query', () => {
    const base = skeleton(build('postgres', 'true').select);
    // A few thousand conditions put together from the pieces an attacker would use: each is refused, or leaves the
    // query's structure outside its own parentheses exactly as it was.
    const pieces = ["'", '"', '`', '(', ')', ';', '--', '/*', '*/', '#', '//', '\\', ' or ', ' union select 1 ', '1=1', "'x'", '$$', "''", 'a', ' '];
    let seed = 20261214;
    const next = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
    let accepted = 0;
    for (let i = 0; i < 4000; i++) {
      const where = Array.from({ length: 1 + (next() % 7) }, () => pieces[next() % pieces.length]!).join('');
      for (const d of SQL_DIALECTS) {
        let checked: string;
        try { checked = checkCondition(d, where); } catch { continue; }
        accepted++;
        const sk = skeleton(build(d, where).select);
        const tail = sk.slice(sk.lastIndexOf('\n  and (') + 8, -1);
        // Outside quoted text, the accepted condition holds no statement end, no comment and no unmatched parenthesis.
        expect(tail, `${d}: ${JSON.stringify(where)}`).not.toMatch(d === 'mysql' || d === 'bigquery' ? /;|--|\/\*|#/ : /;|--|\/\*/);
        let depth = 0;
        for (const ch of tail) { if (ch === '(') depth++; if (ch === ')') depth--; expect(depth, `${d}: ${JSON.stringify(where)}`).toBeGreaterThanOrEqual(0); }
        expect(depth).toBe(0);
        if (d === 'postgres') expect(sk.slice(0, sk.lastIndexOf('\n  and ('))).toBe(base.slice(0, base.lastIndexOf('\n  and (')));
        expect(checked).toBe(where.trim());
      }
    }
    expect(accepted).toBeGreaterThan(200);
  });
});

describe('values are never SQL', () => {
  const hostile = ["x' or '1'='1", "x'; drop table usage; --", 'x\\', "x\\' or 1=1 --", 'x") or ("1"="1', 'x` or 1=1', "o'brien", '', ' ', 'ünïcode ✓', "x'||(select version())||'", '%', '_'];

  it('a customer list names those customers and nobody else, in every dialect', () => {
    for (const d of SQL_DIALECTS) {
      const { select } = ledgerSql({ dialect: d, table: 'billing.usage', columns, period, customers: hostile });
      const sk = skeleton(select);
      // One IN list of as many literals as there were customers, and nothing else new in the query.
      const want = d === 'postgres' ? null : `in (${hostile.map(() => "'?'").join(', ')})`;
      if (want) expect(sk, d).toContain(want);
      expect(sk, d).not.toMatch(/drop table|select version|or 1=1|or '\?'='\?'/);
      expect(sk.match(/\bselect\b/g), d).toHaveLength(1);
    }
    // Each literal reads back as exactly the value given.
    const unquote = (d: SqlDialect, lit: string) => (d === 'postgres'
      ? lit.replace(/^\(|\)$/g, '').split(' || chr(92) || ').map((p) => p.slice(1, -1).replace(/''/g, "'")).join('\\')
      : lit.slice(1, -1).replace(/''/g, "'").replace(/\\\\/g, '\\'));
    for (const d of SQL_DIALECTS) for (const v of hostile) expect(unquote(d, sqlString(d, v)), `${d}: ${v}`).toBe(v);
    expect(() => sqlString('mysql', 'a\nb')).toThrow(/control character/);
    expect(() => sqlString('postgres', 'a\u0000b')).toThrow(/control character/);
  });

  it('column and table names are quoted or refused, and a period is a literal', () => {
    for (const d of SQL_DIALECTS) {
      const q = d === 'bigquery' || d === 'mysql' ? '`' : '"';
      const { select } = ledgerSql({ dialect: d, table: 'billing.usage', period, columns: { customer: 'tenant', quantity: 'q', timestamp: 'occurred_at' }, extra: [`re${q}gion; drop table usage --`, 'select', 'Region'] });
      expect(select, d).toContain(`u.${q}re${q}${q}gion; drop table usage --${q}`);
      expect(select, d).toContain(`u.${q}select${q}`);
      expect(skeleton(select), d).not.toContain('drop table');
      for (const table of ['usage; drop table x', 'usage u, secrets s', "usage'", 'usage)', '(select 1)', 'a b', 'usage`', 'usage"', ...(d === 'bigquery' ? [] : ['usage--', 'my-table'])]) {
        expect(() => ledgerSql({ dialect: d, table, period, columns }), `${d}: ${table}`).toThrow(/characters a table name cannot have/);
      }
      // BigQuery's project names have hyphens: the whole name sits inside backticks, where two of them are no comment.
      if (d === 'bigquery') expect(ledgerSql({ dialect: d, table: 'my-project.billing.usage--', period, columns }).select).toContain('from `my-project.billing.usage--` as u');
      const odd = ledgerSql({ dialect: d, table: 'billing.usage', columns, period: { start: "2026-01-01T00:00:00Z' or '1'='1", end: period.end } }).select;
      expect(skeleton(odd), d).not.toContain("or '?'='?'");
    }
  });
});
