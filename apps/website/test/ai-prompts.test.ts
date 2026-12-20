/**
 * The prompts readers copy into an AI coding agent (src/ai-prompts.ts). A prompt is pasted far from this site, so
 * nothing in it may be wrong quietly: every address is a page and a section that exists, every command and flag is one
 * the CLI has, and every prompt carries the rules for keys and for the provider that its task needs.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AI_PROMPTS, GROUPS, LIBRARY, MARKER, RULES, SITE, STANDING_RULES, fillAiPrompts, promptText, renderLibrary, renderPrompt } from '../src/ai-prompts';
import { pages } from '../src/pages';
import { llmsTxt, pagePath, readPage } from '../src/seo';

const ROOT = join(__dirname, '..');
const REPO = join(ROOT, '..', '..');
const sources = Object.values(pages);
const pathOf = (file: string) => pagePath(file.slice(ROOT.length));
const built = (file: string) => fillAiPrompts(readFileSync(file, 'utf8'));
const cli = readdirSync(join(REPO, 'packages/cli/src')).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join(REPO, 'packages/cli/src', f), 'utf8')).join('\n');
const texts = [...AI_PROMPTS.map((p) => ({ name: p.id, text: promptText(p) })), { name: 'standing rules', text: STANDING_RULES }];

describe('the AI prompts', () => {
  it('have their own names, a group each, and say in a sentence what they do', () => {
    expect(new Set(AI_PROMPTS.map((p) => p.id)).size).toBe(AI_PROMPTS.length);
    expect(new Set(AI_PROMPTS.map((p) => p.title)).size).toBe(AI_PROMPTS.length);
    for (const p of AI_PROMPTS) {
      expect(p.id, p.id).toMatch(/^[a-z-]+$/);
      expect(GROUPS.map((g) => g.id), p.id).toContain(p.group);
      expect(p.about, p.id).toMatch(/\.$/);
      expect(p.rules.length, p.id).toBeGreaterThan(0);
    }
    for (const g of GROUPS) expect(AI_PROMPTS.some((p) => p.group === g.id), g.id).toBe(true);
  });

  it('send the agent only to pages and sections this site has', () => {
    const seen: string[] = [];
    for (const { name, text } of texts) {
      for (const [url] of text.matchAll(/https:\/\/kirbege\.com[^\s)]*/g)) {
        // An address is followed by a space, so that an agent does not fetch it with the sentence's full stop.
        expect(url, `${name}: ${url}`).not.toMatch(/[.,;:]$/);
        const [path, anchor] = url.slice(SITE.length).split('#') as [string, string | undefined];
        seen.push(path);
        if (path === '/llms.txt') continue; // written by the build (seo.ts), tested below
        // A file the site serves as it is (public/): the script a prompt has the agent download.
        if (!anchor && /\.[a-z]+$/.test(path)) { expect(existsSync(join(__dirname, '..', 'public', path)), `${name}: ${url}`).toBe(true); continue; }
        const file = sources.find((f) => pathOf(f) === path);
        expect(file, `${name}: ${url}`).toBeDefined();
        // A section's id may come from a marker the build fills in, so the filled page is what is read.
        if (anchor) expect(built(file!), `${name}: ${url}`).toContain(`id="${anchor}"`);
      }
    }
    expect(seen.length).toBeGreaterThan(AI_PROMPTS.length);
    // Each starts from a page: the steps live there, not in the prompt.
    for (const p of AI_PROMPTS) expect(p.task, p.id).toMatch(/Read https:\/\/kirbege\.com\/|on https:\/\/kirbege\.com\//);
  });

  it('name only commands and flags the CLI has', () => {
    const commands = new Set([...cli.matchAll(/\.command\('([a-z-]+)'/g)].map((m) => m[1]!));
    // Declared with .option('-o, --output <file>', …), or in the table of assure's options as flag: '-o, --output <file>'.
    const flags = new Set([...cli.matchAll(/(?:\.(?:option|requiredOption)\(|flag: )'([^']+)'/g)].flatMap((m) => [...m[1]!.matchAll(/(?<![\w-])(--?[a-zA-Z][\w-]*)/g)].map((x) => x[1]!)));
    let checked = 0;
    for (const { name, text } of texts) {
      for (const [, rest] of text.matchAll(/kirbege ((?:[a-z-]+ ?){1,2})/g)) {
        const first = rest!.trim().split(' ')[0]!;
        if (first === 'only' || first === 'runs') continue; // prose: "Kirbege only reads", not a command
        expect(commands.has(first), `${name}: kirbege ${first}`).toBe(true);
        checked++;
      }
      // Flags of other tools named beside Kirbege's: npx's own, and none else.
      for (const [, flag] of text.matchAll(/(?<![\w-])(--[a-z][a-z-]*|-[a-zA-Z])(?![\w-])/g)) {
        if (flag === '--yes' || flag === '--help') continue;
        expect(flags.has(flag!), `${name}: ${flag}`).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(40);
  });

  it('carry the rules their task needs, and promise nothing', () => {
    for (const p of AI_PROMPTS) {
      const text = promptText(p);
      expect(text, p.id).toContain('Rules for this task:');
      // A task that reads a provider or a database with a key says what to do with the key, and that nothing is changed.
      if (/STRIPE_SECRET_KEY|METRONOME_API_TOKEN|read-only keys|environment variables/.test(p.task)) expect(p.rules, p.id).toContain('keys');
      if (/npx kirbege (assure|scan|migrate|customers)|"npx kirbege assure"/.test(p.task) && p.id !== 'sample') expect(p.rules, p.id).toContain('readOnly');
      if (/report\.json|kirbege-scan\.json|parity\.md/.test(p.task)) expect(p.rules.includes('labels') || p.id === 'migrate' || p.id === 'troubleshoot', p.id).toBe(true);
      expect(p.rules.includes('docs'), p.id).toBe(true);
      expect(text, p.id).not.toMatch(/guarantee|100%|detects every|compliant|certified/i);
      // No key, and nothing that reads like one, is ever part of a prompt.
      expect(text, p.id).not.toMatch(/\b(?:rk|sk)_(?:live|test)_[A-Za-z0-9]{4,}|whsec_[A-Za-z0-9]{4,}/);
    }
    expect(STANDING_RULES).not.toMatch(/guarantee|100%|detects every|compliant|certified/i);
    expect(Object.values(RULES).join(' ')).toMatch(/Never ask me to paste a key/);
  });

  it('are each on a page of the site, and every marker names a prompt', () => {
    const placed = new Map<string, string[]>();
    for (const f of sources) {
      const html = readFileSync(f, 'utf8');
      for (const [, id] of html.matchAll(MARKER)) placed.set(id!, [...(placed.get(id!) ?? []), pathOf(f)]);
      // Filling throws on a name no prompt has.
      const out = fillAiPrompts(html);
      expect(out, pathOf(f)).not.toMatch(/<!-- ai-prompt/);
      // Only the prompts page says what a prompt says.
      if (pathOf(f) !== LIBRARY) expect(out.replace(/<[^>]+>/g, ' '), pathOf(f)).not.toContain('Rules for this task');
      // An element id once a page: the Copy button finds its text by it.
      const ids = [...out.matchAll(/ id="(ai-[^"]+)"/g)].map((m) => m[1]);
      expect(new Set(ids).size, pathOf(f)).toBe(ids.length);
    }
    for (const p of AI_PROMPTS) expect(placed.get(p.id), p.id).toBeDefined();
    expect([...placed.keys()].sort()).toEqual(AI_PROMPTS.map((p) => p.id).sort());
    expect(() => fillAiPrompts('<!-- ai-prompt: nothing-by-this-name -->')).toThrow(/no prompt has that name/);
  });

  it('render with a button that copies the whole text: shown on the prompts page, carried by the button on a guide', () => {
    const p = AI_PROMPTS.find((x) => x.id === 'scan')!;
    const onPage = renderPrompt(p);
    const text = (s: string) => s.replace(/<[^>]+>/g, ' ');
    // On a guide the button carries the text, escaped, and a link leads to where it can be read. The page itself
    // does not say it: an agent sent to the guide by one prompt must not read another's instructions there.
    expect(onPage).toContain(`data-copy-from="${LIBRARY}#scan">Copy prompt</button>`);
    expect(onPage).toContain('--json &gt; kirbege-scan.json');
    expect(onPage).toContain(`<a href="${LIBRARY}#scan">Read the prompt</a>`);
    expect(text(onPage)).not.toMatch(/npx kirbege|Rules for this task|STRIPE_SECRET_KEY/);
    const carried = /data-copy-text="([^"]*)"/.exec(onPage)![1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    expect(carried).toBe(promptText(p));
    // Nothing in the block needs a script or a style of its own (the site's content policy).
    expect(onPage).not.toMatch(/ style=| on[a-z]+=|<script/);
    const inLibrary = renderPrompt(p, 'library');
    expect(inLibrary).toContain('<button type="button" class="btn btn-small" data-copy="ai-prompt-scan">Copy prompt</button>');
    expect(inLibrary).toContain('<pre class="ai-prompt-text" id="ai-prompt-scan"');
    expect(text(inLibrary)).toContain('npx kirbege scan --allow-live-read --json');

    const library = renderLibrary();
    for (const g of GROUPS) expect(library).toContain(`<h2 id="${g.id}">`);
    for (const x of AI_PROMPTS) expect(library).toContain(`<h3 id="${x.id}">`);
  });

  it('the prompts page lists every prompt, the rules, and the section for an instructions file', () => {
    const file = sources.find((f) => pathOf(f) === LIBRARY)!;
    expect(existsSync(file)).toBe(true);
    const html = built(file);
    for (const p of AI_PROMPTS) expect(html).toContain(`id="ai-prompt-${p.id}"`);
    for (const rule of Object.values(RULES)) expect(html).toContain(rule.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
    expect(html).toContain('data-copy="ai-standing"');
    expect(html).toContain('id="privacy"');
  });
});

describe('/llms.txt', () => {
  const site = 'https://kirbege.com';
  const infos = sources.map((f) => readPage(readFileSync(f, 'utf8'), pathOf(f), ''));
  const text = llmsTxt(infos, site);

  it('lists every page once with its description, the documentation and the guides first', () => {
    for (const p of infos.filter((x) => x.path !== '/')) {
      expect(text.split(`(${site}${p.path})`).length, p.path).toBe(2);
      expect(text, p.path).toContain(`${site}${p.path}): ${p.description}`);
    }
    expect(text.startsWith('# Kirbege\n\n> ')).toBe(true);
    expect(text.indexOf('## Documentation')).toBeLessThan(text.indexOf('## Guides'));
    expect(text.indexOf('## Guides')).toBeLessThan(text.indexOf('## Optional'));
    expect(text).toContain(`${site}${LIBRARY}`);
    expect(text).not.toMatch(/guarantee|100%|detects every|compliant|certified/i);
  });
});
