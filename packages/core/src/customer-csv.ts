/**
 * The small CSV files keyed by customer that a person writes or a command suggests: the customer map, the migration
 * map, and the plan, discount, credit and period lists. One reader and one writer, so an ID that holds a comma, a
 * quote or a line break is read back as it was written. Splitting on every comma instead turned the row
 * `Acme, Inc,cus_1` into the customer "Acme" with the provider ID "Inc", without a word.
 */
import { ConfigError } from './config.js';

export interface CustomerCsv {
  /** The first row, trimmed. */
  header: string[];
  /** Every later row that is not blank, trimmed. */
  rows: string[][];
}

/**
 * Reads a comma-separated file with a header row. Refused, because the cells would land in the wrong columns: a row
 * with more values than the header has columns, a quote that is never closed, and text after a closing quote.
 */
export function parseCustomerCsv(text: string, source: string): CustomerCsv {
  const records: string[][] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false; // inside quotes
  let closed = false; // this cell was quoted and its closing quote has been read
  const where = () => `${source}: ${records.length ? `row ${records.length}` : 'the header'}`;
  const endCell = () => { cells.push(cell.trim()); cell = ''; closed = false; };
  const endRecord = () => { endCell(); if (cells.some((c) => c !== '')) records.push(cells); cells = []; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else { quoted = false; closed = true; }
    } else if (ch === ',') endCell();
    else if (ch === '\n') endRecord();
    else if (ch === '"' && !closed && cell.trim() === '') { cell = ''; quoted = true; }
    else if (closed && ch.trim() !== '') throw new ConfigError(`${where()} has text after a closing quote. Quote the whole value, and write a quote inside it twice ("")`);
    else cell += ch;
  }
  if (quoted) throw new ConfigError(`${where()} opens a quote that is never closed`);
  endRecord();
  const [header = [], ...rows] = records;
  rows.forEach((r, i) => {
    if (r.slice(header.length).some((c) => c !== '')) throw new ConfigError(`${source}: row ${i + 1} has ${r.length} cells where the header has ${header.length}: a value with a comma in it needs quotes ("Acme, Inc")`);
  });
  return { header, rows };
}

/**
 * Writes what parseCustomerCsv reads. IDs are written exactly as they are: no apostrophe before a value that a
 * spreadsheet could take for a formula (csvCell), because the command that reads the file would look for that ID.
 */
export function formatCustomerCsv(header: string[], rows: string[][]): string {
  const q = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [header, ...rows].map((r) => `${r.map(q).join(',')}\n`).join('');
}
