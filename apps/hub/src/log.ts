/**
 * Structured JSON logs, sanitized where they are written. Call sites should still pass only IDs, routes, statuses,
 * counts and durations, but a mistake there cannot put a credential, an email address or a request body in a log:
 *
 *   - Field names are an allowlist (FIELD_KINDS). A string under a name not on it is written as "[redacted]"; a
 *     name that looks like a credential ("password", "token", "authorization", ...) is redacted whatever it holds.
 *   - Strings under allowed names are checked by kind: identifiers must look like identifiers, free text goes through
 *     errorText (credential shapes, emails and URLs taken out, cut to 200 characters), URLs keep only their origin.
 *   - Numbers and booleans are kept: counts, statuses and durations.
 *   - Nested objects and arrays follow the same rules (to a depth of 3, 20 entries each); an Error is written as its
 *     name and errorText(message), never its own properties (a library error can carry a request's headers).
 *   - Anything that cannot be read or serialized (a throwing getter, a cycle, a BigInt) drops the fields and says so:
 *     there is no fallback that writes the original object.
 */
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

/** How a field's string value is checked. */
type FieldKind = 'id' | 'word' | 'method' | 'signal' | 'code' | 'host' | 'text' | 'url' | 'route' | 'list';

/**
 * Every structured field the hub logs, by kind. Add a new name here (with its kind) to log it; anything else is
 * redacted. Each kind is a narrow shape, so a credential put in the wrong field does not fit it:
 *   id: a UUID, a number, or lowercase words (job names); word: lowercase words (a mode, a provider, a category);
 *   method: an HTTP method; signal: SIGTERM and the like; code: an errno or Postgres error code; host: an IP address
 *   or localhost; route: a route pattern; url: written as its origin only; list: migration file names;
 *   text: messages and reasons, through errorText.
 */
const FIELD_KINDS: Record<string, FieldKind> = {
  id: 'id', requestId: 'id', user: 'id', org: 'id', organization: 'id', project: 'id', run: 'id', channel: 'id', entry: 'id', job: 'id',
  mode: 'word', provider: 'word', via: 'word', operation: 'word', exposure: 'word', category: 'word', kind: 'word',
  method: 'method', signal: 'signal', code: 'code', host: 'host',
  error: 'text', message: 'text', reason: 'text', at: 'text', names: 'list',
  route: 'route', baseUrl: 'url',
};

const SHAPES: Partial<Record<FieldKind, RegExp>> = {
  id: /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{1,20}|[a-z]{1,30}(-[a-z]{1,30}){0,5})$/i,
  word: /^[a-z]{1,30}([-_.][a-z]{1,30}){0,4}$/,
  method: /^[A-Z]{3,7}$/,
  signal: /^SIG[A-Z0-9]{2,8}$/,
  code: /^(E[A-Z]{2,20}|[0-9A-Z]{5})$/,
  host: /^(localhost|\d{1,3}(\.\d{1,3}){3}|[0-9a-f:.]{2,45})$/i,
  route: /^\/[A-Za-z0-9/_:.*{}|\\-]{0,200}$/,
  list: /^[a-z0-9_.,-]{1,4000}$/,
};

/** Field names that may hold a credential or personal data: redacted whatever their value. */
const SENSITIVE_NAME = /pass(word|wd|phrase)?|secret|token|api[-_]?key|apikey|private|credential|authori[sz]ation|cookie|session[-_]?id|bearer|signature|dsn|connection|database[-_]?url|email|e-mail|phone|body|payload|headers?$/i;

/** Numbers under these names are secrets too (a PIN, a one-time code, a card number). */
const SECRET_NUMBER_NAME = /pass|secret|token|key|^pin$|otp|cvc|cvv|card/i;

const REDACTED = '[redacted]';
const MAX_DEPTH = 3;
const MAX_ENTRIES = 20;

/**
 * Credential shapes that must never reach a log, whatever quoted them. Kept here, next to errorText, so a new
 * credential type the hub handles is added in one place (docs/legal/DEVELOPMENT_SAFETY_RULES.md). Covers: Stripe
 * secret, restricted and publishable keys, OAuth refresh tokens and webhook secrets; the hub's API tokens (kbk_),
 * session secrets (kbs_), sign-in links (kbl_), device ids (kbd_) and Stripe connection states (kbst_); bearer and basic credentials; JSON Web Tokens; Resend keys; Google client secrets and OAuth
 * tokens; Microsoft Entra client secrets; GitHub, GitLab and AWS keys; Slack webhook URLs; credentials inside a URL
 * (a database connection string); PEM private keys; a 32-byte base64 key (HUB_ENCRYPTION_KEY); and key=value pairs
 * whose name says they are secret.
 */
const SECRET_SHAPES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[secret]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s@/]+@/gi, '$1[secret]@'],
  [/https?:\/\/hooks\.slack\.com\/\S+/gi, '[secret]'],
  [/\b(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]+/g, '[secret]'],
  [/\b(?:rt|whsec|kbk|kbs|kbl|kbd|kbst)_[A-Za-z0-9_-]{8,}/g, '[secret]'],
  [/\bre_[A-Za-z0-9_]{16,}/g, '[secret]'],
  [/\bGOCSPX-[A-Za-z0-9_-]{10,}/g, '[secret]'],
  [/\bya29\.[A-Za-z0-9_-]{10,}/g, '[secret]'],
  [/\b1\/\/[A-Za-z0-9_-]{20,}/g, '[secret]'],
  [/\b[A-Za-z0-9_-]{3}\dQ~[A-Za-z0-9_.~-]{20,}/g, '[secret]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|glpat-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})/g, '[secret]'],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, '[secret]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [secret]'],
  [/((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret)["']?\s*[=:]\s*["']?)[^\s"'&,;]+/gi, '$1[secret]'],
  [/(^|[^A-Za-z0-9+/])[A-Za-z0-9+/]{43}=(?![A-Za-z0-9+/=])/g, '$1[secret]'],
];

/**
 * Last, any long run of token characters mixing letters and digits (an API key, a hex token, base64, a path of
 * secrets): no shape is needed to know it should not be in a log. UUIDs are kept: they are the hub's identifiers.
 */
const LONG_TOKEN = /[A-Za-z0-9+/=_~.-]{32,}/g;
const UUID_RUN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Takes credential-shaped strings out of a text (see SECRET_SHAPES). */
export function redactSecrets(text: string): string {
  return SECRET_SHAPES.reduce((t, [re, to]) => t.replace(re, to), text)
    .replace(LONG_TOKEN, (run) => (UUID_RUN.test(run) || !/[A-Za-z]/.test(run) || !/\d/.test(run) ? run : '[secret]'));
}

/**
 * An error's text for a log line. The mailer's own errors carry no address, but an error passed up from a library
 * can quote the recipient, a URL with a secret in it ("550 <someone@example.com> rejected") or a key, and logs must
 * hold none of them: anything shaped like a credential, an email address or a URL is taken out, and the text is cut
 * to 200 characters.
 */
export function errorText(err: unknown): string {
  let message: string;
  try {
    message = err instanceof Error ? String(err.message) : typeof err === 'string' ? err : String(err);
  } catch {
    message = 'unreadable error';
  }
  // URLs first (a URL is "[url]" whatever is in it), then credential shapes, then email addresses.
  return redactSecrets(message.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')).replace(/[^\s<>()"',;:]+@[^\s<>()"',;:]+/g, '[address]').slice(0, 200);
}

/** The first stack frame in the hub's own code, as file:line:column: where an error was thrown, without its text. */
export function thrownAt(err: unknown): string | undefined {
  let stack: unknown;
  try { stack = (err as { stack?: unknown } | null)?.stack; } catch { return undefined; }
  if (typeof stack !== 'string') return undefined;
  const frame = stack.split('\n').slice(1).find((l) => !l.includes('node_modules') && !l.includes('node:'));
  return /([^/\\(\s]+:\d+:\d+)\)?$/.exec(frame ?? '')?.[1];
}

/** The value of one field, by its name's kind. Never returns the input object itself. */
function cleanValue(name: string | undefined, value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value ?? null;
  // Counts and flags are kept even under a name like "emails" or "sessions"; a number named like a secret is not.
  if (typeof value === 'number' || typeof value === 'boolean') {
    if (name !== undefined && SECRET_NUMBER_NAME.test(name)) return REDACTED;
    return typeof value === 'number' && !Number.isFinite(value) ? String(value) : value;
  }
  if (name !== undefined && SENSITIVE_NAME.test(name)) return REDACTED;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error) return { name: /^[A-Za-z]{1,40}$/.test(value.name) ? value.name : 'Error', message: errorText(value) };
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'string') return cleanString(name, value);
  if (typeof value === 'object') {
    if (depth >= MAX_DEPTH) return '[nested]';
    if (Array.isArray(value)) return value.slice(0, MAX_ENTRIES).map((v) => cleanValue(name, v, depth + 1));
    return cleanObject(value as Record<string, unknown>, depth + 1);
  }
  return REDACTED; // functions, symbols
}

function cleanString(name: string | undefined, value: string): string {
  const kind = name === undefined ? undefined : FIELD_KINDS[name];
  if (kind === undefined) return REDACTED;
  if (kind === 'text') return errorText(value);
  if (kind === 'url') { try { return new URL(value).origin; } catch { return REDACTED; } }
  // A shaped value must fit its shape and hold nothing credential-shaped (an AWS key fits "code"-like shapes).
  return SHAPES[kind]!.test(value) && redactSecrets(value) === value ? value : REDACTED;
}

function cleanObject(o: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o).slice(0, MAX_ENTRIES * 2)) {
    // A key is a name we may write: short and plain, or it is replaced (its value is still cleaned under no kind).
    const key = /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k) ? k : 'field';
    out[key] = cleanValue(key === 'field' ? undefined : k, o[k], depth);
  }
  return out;
}

/** The fields of a log line, sanitized (see the top of this file). Exported for tests. */
export function sanitizeFields(fields: unknown): Record<string, unknown> {
  if (fields === null || fields === undefined) return {};
  if (typeof fields !== 'object' || Array.isArray(fields)) return { fields: REDACTED };
  const out = cleanObject(fields as Record<string, unknown>, 0);
  // The line's own keys cannot be overwritten by a field.
  for (const reserved of ['t', 'level', 'msg']) if (reserved in out) { out[`field_${reserved}`] = out[reserved]; delete out[reserved]; }
  return out;
}

/** A log message: written by the hub, but it may quote configuration, so it is cleaned like free text (not cut). */
function cleanMessage(msg: unknown): string {
  let text: string;
  try { text = typeof msg === 'string' ? msg : String(msg); } catch { text = 'unreadable message'; }
  return redactSecrets(text).replace(/[^\s<>()"',;:]+@[^\s<>()"',;:]+/g, '[address]').slice(0, 500);
}

export function jsonLogger(write: (line: string) => void = (l) => process.stdout.write(l)): Logger {
  const emit = (level: string, msg: string, fields?: LogFields) => {
    const t = new Date().toISOString();
    const message = cleanMessage(msg);
    let line: string;
    try {
      line = JSON.stringify({ t, level, msg: message, ...sanitizeFields(fields) });
    } catch {
      // Never fall back to the original fields: write the message alone and say why.
      line = JSON.stringify({ t, level, msg: message, logError: 'fields dropped: they could not be sanitized' });
    }
    write(`${line}\n`);
  };
  return { info: (m, f) => emit('info', m, f), warn: (m, f) => emit('warn', m, f), error: (m, f) => emit('error', m, f) };
}

export const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
