/**
 * Text that came from a file someone else wrote (a scenario's name, a customer id, a value, a path) as inert
 * Markdown on one line, for a report that is posted as a pull request comment or a job summary.
 *
 * Only the table's own `|` was escaped before, so a name could carry markup of its own into the comment the
 * action posts under the repository's name: a link or an image, a code span that swallows the rest of the row, or
 * an @mention that notifies a person or a team each time the check runs. Here every character Markdown reads as
 * markup is escaped (it shows as itself), `<`, `>` and `&` become entities, and an `@` that would start a mention
 * is followed by a zero-width space. An address such as a@b.example is left as it is: GitHub reads no mention there.
 */
export function mdText(s: string): string {
  return s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*[\]|~]/g, '\\$&')
    // An underscore inside a word (cus_123) is not markup and stays readable; one at a word's edge would be.
    .replace(/(^|[^0-9A-Za-z])_|_(?=[^0-9A-Za-z]|$)/g, (_m, before: string | undefined) => (before === undefined ? '\\_' : `${before}\\_`))
    .replace(/(^|[^0-9A-Za-z])@(?=[0-9A-Za-z])/g, '$1@&#8203;')
    .replace(/\s*\r?\n\s*/g, ' ');
}

/** The same text inside a code span: backticks cannot be escaped there, so they are shown as apostrophes. */
export function mdCode(s: string): string {
  return `\`${s.replace(/`/g, "'").replace(/\s*\r?\n\s*/g, ' ')}\``;
}
