/** Log lines never carry an email address or a URL, whatever a library's error text quotes. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { errorText } from '../src/log.js';

describe('an error\'s text for a log line', () => {
  it('keeps the mailer\'s own errors as they are', () => {
    expect(errorText(new Error('email provider returned HTTP 422'))).toBe('email provider returned HTTP 422');
    expect(errorText('fetch failed')).toBe('fetch failed');
  });

  it('takes out addresses and URLs, and cuts the text to 200 characters', () => {
    expect(errorText(new Error('550 5.1.1 <jane.doe+billing@example.co.uk>: Recipient address rejected'))).toBe('550 5.1.1 <[address]>: Recipient address rejected');
    expect(errorText(new Error('to finance@acme.test, cfo@acme.test failed'))).toBe('to [address], [address] failed');
    expect(errorText(new Error('request to https://hooks.slack.com/services/T000/B000/secret failed, reason: timeout'))).toBe('request to [url] failed, reason: timeout');
    expect(errorText(new Error('connect postgres://hub:pw@db.internal:5432/hub refused'))).toBe('connect [url] refused');
    expect(errorText(new Error('x'.repeat(500)))).toHaveLength(200);
  });
});

// ---------------------------------------------------------------- the logger itself

import { jsonLogger, redactSecrets, sanitizeFields, type LogFields } from '../src/log.js';

/** Every credential format the hub or its integrations handle, as it would appear in the wild. */
const SECRETS = {
  stripeSecret: `sk_live_${'4eC39HqLyjWDarjtT1zdp7dc'}`,
  stripeTest: `sk_test_${'51Hx'.repeat(6)}`,
  stripeRestricted: `rk_live_${'51HxRestricted'.repeat(2)}`,
  stripePublishable: `pk_test_${'TYooMQauvdEDq54NiTphI7jx'}`,
  stripeRefresh: `rt_${'Refresh0Token1Value2Xyz'}`,
  stripeWebhook: `whsec_${'WebhookSigning0Secret1Value'}`,
  hubToken: `kbk_${'T'.repeat(43)}`,
  hubSession: `kbs_${'S'.repeat(43)}`,
  hubSignInLink: `kbl_${'L'.repeat(43)}`,
  hubDevice: `kbd_${'D'.repeat(43)}`,
  hubStripeState: `kbst_${'O'.repeat(43)}`,
  resend: `re_${'ResendKey1234567890abcd'}`,
  googleSecret: `GOCSPX-${'GoogleClientSecret0123'}`,
  googleAccess: `ya29.${'a0AfH6SMGoogleAccessToken'}`,
  googleRefresh: `1//${'0gGoogleRefreshTokenValue0123456'}`,
  microsoftSecret: `abc8Q~${'MicrosoftEntraClientSecretValue12'}`,
  workos: `sk_test_${'a2V5XzAxSFdPUktPU0tFWQ'}`,
  // Fake values are assembled at run time so the secret scanner (gitleaks) has no credential literal to flag.
  jwt: ['eyJhbGciOiJSUzI1NiJ9', 'eyJzdWIiOiJqYW5lIn0', 'c2lnbmF0dXJlLXZhbHVl'].join('.'),
  github: `ghp_${'G'.repeat(36)}`,
  gitlab: `glpat-${'GitLabToken12345678'}`,
  aws: 'AKIA0000000000000000',
  encryptionKey: 'q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJq8M=',
  dbPassword: 'Pg-Sup3r-S3cret',
  metronome: 'b1f0c3d2e4a5968778695a4b3c2d1e0f',
  slackPath: 'T0FAKE00/B0FAKE00/SlackWebhookSecretPart',
  pemBody: 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
  email: 'jane.doe@customer.example',
};
const ALL = Object.values(SECRETS);

function capture() {
  const lines: string[] = [];
  return { log: jsonLogger((l) => lines.push(l)), lines, text: () => lines.join('') };
}
const leaks = (out: string) => ALL.filter((s) => out.includes(s));

describe('the JSON logger sanitizes every field it writes', () => {
  it('drops every provider credential format, whatever field it is put in', () => {
    const { log, text } = capture();
    for (const [name, secret] of Object.entries(SECRETS)) {
      // Under an unknown name, a known free-text name, an identifier name, and a credential-like name.
      // A bare password cannot be told from a word in free text: there it appears as it would leak, in a URL or as key=value.
      const inText = name === 'dbPassword' ? `postgres://hub:${secret}@db:5432/hub password=${secret}` : secret;
      log.error('provider call failed', { [name]: secret, message: `failed with ${inText}`, reason: inText, id: secret, provider: secret, code: secret, host: secret, route: secret, apiKey: secret } as LogFields);
    }
    expect(leaks(text())).toEqual([]);
    for (const line of text().trim().split('\n')) expect(() => JSON.parse(line)).not.toThrow();
  });

  it('nested objects and arrays: credentials, authorization headers and cookies at any depth', () => {
    const { log, text } = capture();
    const nested = {
      request: { headers: { Authorization: `Bearer ${SECRETS.hubToken}`, Cookie: `kb_session=${SECRETS.hubSession}`, 'x-api-key': SECRETS.metronome } },
      config: { databaseUrl: `postgres://hub:${SECRETS.dbPassword}@db.internal:5432/hub`, oauth: { refresh_token: SECRETS.stripeRefresh, access_token: SECRETS.googleAccess } },
      list: [{ password: SECRETS.dbPassword }, { webhookSecret: SECRETS.stripeWebhook }, [SECRETS.stripeSecret, { deeper: { deepest: SECRETS.github } }]],
      customer: { email: SECRETS.email, invoices: [{ amount: 12_00, card: '4242424242424242' }] },
    };
    log.info('nested', nested as unknown as LogFields);
    expect(leaks(text())).toEqual([]);
    expect(text()).not.toContain('4242424242424242');
  });

  it('authorization headers and bearer tokens in free text', () => {
    const { log, text } = capture();
    log.warn('upstream refused', { message: `Authorization: Bearer ${SECRETS.jwt}`, error: `Basic ${Buffer.from(`user:${SECRETS.dbPassword}`).toString('base64')}` });
    log.warn('upstream refused', { message: `token=${SECRETS.metronome}&api_key=${SECRETS.metronome}` });
    expect(leaks(text())).toEqual([]);
  });

  it('database URLs, Slack webhooks and private keys, in the message itself too', () => {
    const { log, text } = capture();
    log.error(`refusing to start: could not connect to postgres://kirbege:${SECRETS.dbPassword}@db:5432/kirbege`);
    log.error('slack', { message: `POST https://hooks.slack.com/services/${SECRETS.slackPath} failed` });
    const pem = (kind: string) => `-----BEGIN ${kind}KEY-----`;
    log.error(`key ${pem('PRIVATE ')}\n${SECRETS.pemBody}\n-----END PRIVATE KEY-----`, { reason: `${pem('RSA PRIVATE ')}${SECRETS.pemBody}` });
    expect(leaks(text())).toEqual([]);
  });

  it('exceptions: only the name and the sanitized message, never their own properties or stack', () => {
    const { log, text } = capture();
    const err = Object.assign(new Error(`request failed for ${SECRETS.email} with ${SECRETS.stripeRestricted}`), {
      config: { headers: { Authorization: `Bearer ${SECRETS.hubToken}` } }, response: { data: { secret: SECRETS.stripeWebhook } },
    });
    log.error('unhandled', { error: err } as unknown as LogFields);
    log.error('unhandled', { list: [err] } as unknown as LogFields);
    const out = text();
    expect(leaks(out)).toEqual([]);
    expect(out).not.toContain('    at ');
    expect(JSON.parse(out.split('\n')[0]!).error).toEqual({ name: 'Error', message: 'request failed for [address] with [secret]' });
  });

  it('unknown string fields are redacted; known ones are checked by kind', () => {
    expect(sanitizeFields({ customerName: 'Acme Corp', note: 'call Jane', route: '/o/:org/p/:project', id: 'f2b1c3d4-0000-4000-8000-000000000000', method: 'POST', status: 429, ms: 12, duplicate: true, emails: 3, sessions: 2, baseUrl: 'https://user:pw@hub.example.com/path?token=x' }))
      .toEqual({ customerName: '[redacted]', note: '[redacted]', route: '/o/:org/p/:project', id: 'f2b1c3d4-0000-4000-8000-000000000000', method: 'POST', status: 429, ms: 12, duplicate: true, emails: 3, sessions: 2, baseUrl: 'https://hub.example.com' });
    // An identifier that is not shaped like one is not written.
    expect(sanitizeFields({ org: 'jane@customer.example', job: 'missed runs; drop table' })).toEqual({ org: '[redacted]', job: '[redacted]' });
    // Numbers named like secrets are secrets.
    expect(sanitizeFields({ pin: 1234, otp: 998877, cardNumber: 4242424242424242 })).toEqual({ pin: '[redacted]', otp: '[redacted]', cardNumber: '[redacted]' });
  });

  it('request and response bodies and customer billing data are not logged', () => {
    const { log, text } = capture();
    log.info('report ingested', { id: '6f1c2a9e-1b2c-4d3e-8f4a-5b6c7d8e9f00', body: JSON.stringify({ customer: 'cus_123', email: SECRETS.email }), payload: 'x', invoice: 'in_123 for $1,234.56 to Acme' } as LogFields);
    const line = JSON.parse(text()) as Record<string, unknown>;
    expect(line).toMatchObject({ id: '6f1c2a9e-1b2c-4d3e-8f4a-5b6c7d8e9f00', body: '[redacted]', payload: '[redacted]', invoice: '[redacted]' });
    expect(text()).not.toContain('cus_123');
  });

  it('malformed input: cycles, throwing getters, BigInt, symbols, functions, odd keys, non-objects', () => {
    const { log, lines } = capture();
    const cyclic: Record<string, unknown> = { id: 'a' };
    cyclic.self = cyclic;
    const getter = Object.defineProperty({ id: 'b' }, 'secret', { enumerable: true, get() { throw new Error(SECRETS.stripeSecret); } });
    const inputs: unknown[] = [
      cyclic, getter, { count: 10n, sym: Symbol('x'), fn: () => SECRETS.hubToken, nan: Number.NaN, date: new Date(0), bad: new Date('x') },
      { 'Authorization: Bearer x': SECRETS.hubToken, ['a'.repeat(100)]: SECRETS.hubToken, t: 'overwrite', level: 'fake', msg: 'forged' },
      'a string', 42, [SECRETS.hubToken], null, undefined,
    ];
    for (const f of inputs) log.info('odd', f as LogFields);
    expect(lines).toHaveLength(inputs.length);
    const out = lines.join('');
    expect(leaks(out)).toEqual([]);
    for (const l of lines) {
      const parsed = JSON.parse(l) as Record<string, unknown>;
      expect(parsed.msg).toBe('odd');
      expect(['info']).toContain(parsed.level);
    }
    // A field cannot overwrite the line's own keys.
    expect(JSON.parse(lines[3]!)).toMatchObject({ level: 'info', msg: 'odd', field_level: '[redacted]', field_msg: '[redacted]' });
  });

  it('when sanitizing itself fails, writes the message alone and never the original fields', () => {
    const { log, text } = capture();
    const hostile = new Proxy({}, { ownKeys() { throw new Error(SECRETS.stripeSecret); } });
    log.error('job failed', hostile as LogFields);
    const line = JSON.parse(text()) as Record<string, unknown>;
    expect(line).toMatchObject({ level: 'error', msg: 'job failed', logError: 'fields dropped: they could not be sanitized' });
    expect(leaks(text())).toEqual([]);
  });

  it('the counts the hub logs when it starts are written, not redacted', () => {
    // A number under a name that reads like a secret ("...Key", "tokens") is redacted. server.ts has no test of its
    // own, so its field names are read from the source: each must be one a count survives under.
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.ts'), 'utf8');
    const names = new Set<string>();
    for (const call of source.matchAll(/\blog\.(?:info|warn|error)\([^\n]*?\{([^\n]*)\}\s*\)/g)) {
      for (const key of call[1]!.matchAll(/(?:^|,)\s*([A-Za-z_]\w*)\s*:/g)) names.add(key[1]!);
    }
    expect([...names]).toEqual(expect.arrayContaining(['stored', 'undecryptable', 'underPrevious', 'rows', 'port']));
    for (const name of names) expect(sanitizeFields({ [name]: 3 }), name).toEqual({ [name]: 3 });
  });

  it('redactSecrets leaves ordinary text alone', () => {
    const plain = 'report ingested for project production-billing: 4 discrepancies, 2 confirmed, HTTP 201 in 35 ms';
    expect(redactSecrets(plain)).toBe(plain);
    expect(redactSecrets(`token expired after 15 minutes`)).toBe('token expired after 15 minutes');
  });
});
