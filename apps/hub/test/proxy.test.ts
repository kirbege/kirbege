import { describe, expect, it } from 'vitest';
import { startHub } from './helpers.js';

/** 35 sign-in requests, each with its own X-Forwarded-For (as written, or after what the client claimed). */
async function signInFlood(trustProxy: boolean, forwarded: (i: number) => string = (i) => `10.0.0.${i}`) {
  const hub = await startHub({ trustProxy });
  for (let i = 0; i < 35; i++) {
    await hub.app.request('http://hub.test/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': forwarded(i), Origin: 'http://hub.test' },
      body: `email=user${i}%40example.com`,
    });
  }
  return hub.mailer.sent.length;
}

describe('sign-in limit per address', () => {
  it('ignores X-Forwarded-For unless a trusted proxy sets it, so a client cannot dodge the limit', async () => {
    expect(await signInFlood(false)).toBe(30); // one address: the limit of 30 holds
    expect(await signInFlood(true)).toBe(35); // behind a proxy: each forwarded address is its own client
  }, 60_000);

  it('behind a proxy, reads the address the proxy appended, not the ones the client wrote before it', async () => {
    // The client claims a new address each time; the proxy appends the real one, always the same.
    expect(await signInFlood(true, (i) => `10.9.9.${i}, 203.0.113.7`)).toBe(30);
  }, 60_000);
});
