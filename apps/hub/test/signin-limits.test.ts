/** Sign-in email limits: per address per 15 minutes, per address per day (no inbox flooding), never revealed. */
import { describe, expect, it } from 'vitest';
import { createHubApp } from '../src/app.js';
import { createPgliteDb, migrate } from '../src/db.js';
import { silentLogger } from '../src/log.js';
import { MemoryMailer } from '../src/mail.js';

describe('sign-in email limits', () => {
  it('sends at most 20 sign-in emails a day to one address, however the requests are spread', async () => {
    const db = await createPgliteDb();
    await migrate(db);
    const mailer = new MemoryMailer();
    let t = Date.UTC(2026, 11, 1);
    const app = createHubApp({ db, mailer, log: silentLogger, baseUrl: 'http://hub.test', now: () => new Date(t) });
    const ask = () => app.request('http://hub.test/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'http://hub.test' }, body: 'email=victim%40example.com' });
    // 5 requests every 16 minutes for 8 hours: the 15-minute limit alone would allow all 150.
    for (let i = 0; i < 30; i++) {
      for (let k = 0; k < 5; k++) expect((await ask()).status).toBe(200); // the same answer, throttled or not
      t += 16 * 60_000;
    }
    expect(mailer.sent.filter((m) => m.to === 'victim@example.com')).toHaveLength(20);
    t += 24 * 3_600_000; // a day later, sign-in works again
    await ask();
    expect(mailer.sent.filter((m) => m.to === 'victim@example.com')).toHaveLength(21);
  }, 120_000);
});
