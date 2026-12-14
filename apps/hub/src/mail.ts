/** Outgoing email. ConsoleMailer is for local development only: it prints sign-in links. */
export interface Mail { to: string; subject: string; text: string; html?: string }
export interface Mailer { send(mail: Mail): Promise<void> }

export class MemoryMailer implements Mailer {
  sent: Mail[] = [];
  async send(mail: Mail): Promise<void> { this.sent.push(mail); }
}

export class ConsoleMailer implements Mailer {
  async send(mail: Mail): Promise<void> {
    process.stderr.write(`\n[dev mail] to ${mail.to}: ${mail.subject}\n${mail.text}\n\n`);
  }
}

/** Resend's HTTP API (POST /emails). The API key comes from the environment and is never logged. */
export class ResendMailer implements Mailer {
  constructor(private readonly apiKey: string, private readonly from: string, private readonly fetchImpl: typeof fetch = fetch) {}
  async send(mail: Mail): Promise<void> {
    const res = await this.fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(15_000), // a mail provider that never answers must not hold a sign-in or an alert
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: [mail.to], subject: mail.subject, text: mail.text, ...(mail.html ? { html: mail.html } : {}) }),
    });
    if (res.status >= 300) throw new Error(`email provider returned HTTP ${res.status}`);
  }
}
