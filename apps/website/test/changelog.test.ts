import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CHANGELOG_SOURCE, parseChangelog, renderChangelog, summarize } from '../src/changelog';

const SAMPLE = `# Changelog

Intro text.

## Unreleased

### Added

- **A bold lead.** And the rest of the entry,
  over two lines.
- \`kirbege record --control-token\`: a first sentence. A second one.

## 0.1.0

First version: the \`kirbege\` CLI.

### Fixed

- Plain entry with a [link](https://example.com) <b>and markup</b>.
`;

describe('the changelog page', () => {
  it('reads releases, sections and entries in file order', () => {
    const r = parseChangelog(SAMPLE);
    expect(r.map((x) => x.version)).toEqual(['Unreleased', '0.1.0']);
    expect(r[0]!.sections[0]!.items).toEqual(['A bold lead', '`kirbege record --control-token`: a first sentence']);
    expect(r[1]!.sections[0]!.items).toEqual(['Plain entry with a link <b>and markup</b>']);
  });

  it('summarizes an entry by its bold lead, or else its first sentence', () => {
    expect(summarize('**Lead.** Rest')).toBe('Lead');
    expect(summarize('One. Two.')).toBe('One');
    expect(summarize('No full stop')).toBe('No full stop');
    expect(summarize('Hub: an error is logged. More.')).toBe('Hub: an error is logged');
    expect(summarize('`f({ a: 1. })` does it. More.')).toBe('`f({ a: 1. })` does it');
  });

  it('escapes the text and marks the unreleased section as not yet published', () => {
    const html = renderChangelog(SAMPLE);
    expect(html).toContain('&lt;b&gt;and markup&lt;/b&gt;');
    expect(html).toContain('<code>kirbege record --control-token</code>: a first sentence');
    expect(html).toContain('id="unreleased"');
    expect(html).toContain('not yet published to npm');
    expect(html).toContain('id="v0-1-0"');
    expect(html).toContain('<p>First version: the <code>kirbege</code> CLI.</p>');
  });

  it('finds at least one release with entries in the real CHANGELOG.md', () => {
    const releases = parseChangelog(readFileSync(CHANGELOG_SOURCE, 'utf8'));
    expect(releases.length).toBeGreaterThan(0);
    for (const r of releases) expect(r.intro.length + r.sections.flatMap((s) => s.items).length, r.version).toBeGreaterThan(0);
    expect(releases.at(-1)!.version).toBe('0.1.0');
  });
});
