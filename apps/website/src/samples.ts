// Renders the sample reports in public/samples (written by scripts/website-samples.sh with the CLI itself) into pages
// at build time: <!-- sample:path.md --> becomes that report as HTML. Only the Markdown Kirbege writes is handled:
// headings, paragraphs, lists, tables, **bold** and `code`.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { esc } from './escape.js';

export const SAMPLES_DIR = fileURLToPath(new URL('../public/samples/', import.meta.url));
export const SAMPLE_MARKER = /<!-- sample:([A-Za-z0-9_./-]+\.md) -->/g;

const inline = (s: string) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
const cells = (row: string) => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

export function markdownToHtml(md: string): string {
  const lines = md.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l.trim()) continue;
    const h = /^(#{1,3}) (.*)$/.exec(l);
    if (h) { const n = Math.min(4, h[1]!.length + 1); out.push(`<h${n}>${inline(h[2]!)}</h${n}>`); continue; }
    if (l.startsWith('|') && lines[i + 1]?.startsWith('|---')) {
      const head = cells(l);
      i++;
      const body: string[][] = [];
      while (lines[i + 1]?.startsWith('|')) body.push(cells(lines[++i]!));
      out.push(`<div class="table-scroll"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (l.startsWith('- ')) {
      const items = [l];
      while (lines[i + 1]?.startsWith('- ')) items.push(lines[++i]!);
      out.push(`<ul>${items.map((x) => `<li>${inline(x.slice(2))}</li>`).join('')}</ul>`);
      continue;
    }
    const para = [l];
    while (lines[i + 1]?.trim() && !/^(#|\||- )/.test(lines[i + 1]!)) para.push(lines[++i]!);
    out.push(`<p>${inline(para.join(' '))}</p>`);
  }
  return out.join('\n');
}

export function renderSamples(html: string): string {
  return html.replace(SAMPLE_MARKER, (_m, path: string) => {
    if (path.includes('..')) throw new Error(`sample path ${path} leaves the samples folder`);
    return `<div class="sample-report">${markdownToHtml(readFileSync(SAMPLES_DIR + path, 'utf8'))}</div>`;
  });
}
