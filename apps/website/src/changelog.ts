// The /changelog/ page's release list, built from the repository's CHANGELOG.md so the two cannot disagree.
// Each change is shown by its bold lead (the changelog's own one-line summary) or, without one, its first sentence;
// the full entry stays in CHANGELOG.md, which the page links.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { esc } from './escape.js';

export const CHANGELOG_MARKER = '<!-- changelog -->';
export const CHANGELOG_SOURCE = fileURLToPath(new URL('../../../CHANGELOG.md', import.meta.url));

export interface Release { version: string; intro: string; sections: { title: string; items: string[] }[] }

/** Releases in file order: `## <version>` headings, a paragraph before any subsection, `### <kind>` subsections, top-level `- ` bullets. */
export function parseChangelog(md: string): Release[] {
  const releases: Release[] = [];
  let bullet: string[] | undefined;
  const flush = () => {
    const section = releases.at(-1)?.sections.at(-1);
    if (bullet && section) section.items.push(summarize(bullet.join(' ')));
    bullet = undefined;
  };
  for (const line of md.split('\n')) {
    if (line.startsWith('## ')) { flush(); releases.push({ version: line.slice(3).trim(), intro: '', sections: [] }); continue; }
    if (!releases.length) continue;
    if (line.startsWith('### ')) { flush(); releases.at(-1)!.sections.push({ title: line.slice(4).trim(), items: [] }); continue; }
    if (line.startsWith('- ')) { flush(); bullet = [line.slice(2).trim()]; continue; }
    if (bullet && /^\s+\S/.test(line)) bullet.push(line.trim());
    else if (!bullet && line.trim() && !releases.at(-1)!.sections.length) releases.at(-1)!.intro = `${releases.at(-1)!.intro} ${line.trim()}`.trim();
    else if (!line.trim()) continue;
    else flush();
  }
  flush();
  return releases.filter((r) => r.intro || r.sections.some((s) => s.items.length));
}

/** An entry's bold lead, or its first sentence. Markdown links keep their text only. */
export function summarize(entry: string): string {
  const text = entry.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  const lead = /^\*\*(.+?)\*\*/.exec(text);
  if (lead) return lead[1]!.replace(/[.:]$/, '');
  return firstSentence(text).replace(/[.:]$/, '');
}

/** Up to the first full stop followed by a space, outside inline code: `Hub: …` and `f({ a: 1 })` are not sentence ends. */
function firstSentence(text: string): string {
  let code = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '`') code = !code;
    else if (!code && text[i] === '.' && (i + 1 === text.length || /\s/.test(text[i + 1]!))) return text.slice(0, i + 1);
  }
  return text;
}

/** Inline code and bold only: everything else is escaped text. */
const inline = (s: string) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
const anchor = (v: string) => (/^unreleased$/i.test(v) ? 'unreleased' : `v${v.replace(/[^0-9a-z]+/gi, '-')}`);

export function renderChangelog(md: string): string {
  return parseChangelog(md).map((r) => {
    const unreleased = /^unreleased$/i.test(r.version);
    const title = unreleased ? 'Unreleased' : r.version;
    const note = unreleased ? '<p class="sub">In the repository, not yet published to npm.</p>' : '';
    const intro = r.intro ? `<p>${inline(r.intro.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'))}</p>` : '';
    const body = r.sections.filter((s) => s.items.length).map((s) =>
      `<h3>${esc(s.title)}</h3><ul>${s.items.map((i) => `<li>${inline(i)}</li>`).join('')}</ul>`).join('');
    return `<section class="changelog-release"><h2 id="${anchor(r.version)}">${esc(title)}</h2>${note}${intro}${body}</section>`;
  }).join('\n');
}

export function changelogPlugin(): Plugin {
  return {
    name: 'kirbege-changelog',
    transformIndexHtml(html) {
      return html.includes(CHANGELOG_MARKER) ? html.replace(CHANGELOG_MARKER, renderChangelog(readFileSync(CHANGELOG_SOURCE, 'utf8'))) : html;
    },
  };
}
