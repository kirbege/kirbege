/** Outgoing email through Resend: every sign-in link in production goes this way. The network is faked. */
import { describe, expect, it } from 'vitest';
import { ResendMailer } from '../src/mail.js';

const KEY = 're_test_secret_key_value';

function fakeResend(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(status < 300 ? { id: 'email_1' } : { message: `rejected ${KEY}` }), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('ResendMailer', () => {
  it('posts one email to Resend, the key only in the Authorization header', async () => {
    const { calls, fetchImpl } = fakeResend();
    await new ResendMailer(KEY, 'Kirbege <signin@kirbege.test>', fetchImpl).send({ to: 'ann@acme.test', subject: 'Your sign-in link', text: 'https://hub.test/auth/verify?token=x' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.resend.com/emails');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.headers).toEqual({ Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' });
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toEqual({ from: 'Kirbege <signin@kirbege.test>', to: ['ann@acme.test'], subject: 'Your sign-in link', text: 'https://hub.test/auth/verify?token=x' });
    expect(String(calls[0]!.init.body)).not.toContain(KEY);
  });

  it('sends the HTML part when there is one', async () => {
    const { calls, fetchImpl } = fakeResend();
    await new ResendMailer(KEY, 'f@x.test', fetchImpl).send({ to: 'a@x.test', subject: 's', text: 't', html: '<p>t</p>' });
    expect(JSON.parse(String(calls[0]!.init.body)).html).toBe('<p>t</p>');
  });

  it('fails when Resend refuses, saying only the status: never the key, the address or Resend\'s reply', async () => {
    for (const status of [401, 422, 429, 500]) {
      const { fetchImpl } = fakeResend(status);
      const err = await new ResendMailer(KEY, 'f@x.test', fetchImpl).send({ to: 'ann@acme.test', subject: 's', text: 't' }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(`email provider returned HTTP ${status}`);
    }
  });

  it('passes on a network failure, so the caller can log it and the sign-in page still answers the same', async () => {
    const fetchImpl = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    await expect(new ResendMailer(KEY, 'f@x.test', fetchImpl).send({ to: 'a@x.test', subject: 's', text: 't' })).rejects.toThrow('fetch failed');
  });
});
