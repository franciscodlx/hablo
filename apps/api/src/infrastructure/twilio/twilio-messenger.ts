import { type Messenger } from '../../application/ports.js';
import { TwilioApiError, type TwilioCredentials } from './twilio-rest-caller.js';

/**
 * SMS through Twilio Messaging (`POST /2010-04-01/Accounts/{sid}/Messages.json`), ADR 0012.
 * Note: SMS to US numbers from a US long code requires A2P 10DLC registration; international
 * destinations depend on the country's rules. A failed SMS never blocks the callback.
 */
export class TwilioMessenger implements Messenger {
  constructor(
    private readonly credentials: TwilioCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async sendSms(message: {
    readonly to: string;
    readonly from: string;
    readonly body: string;
  }): Promise<void> {
    const { accountSid, authToken } = this.credentials;
    const base = (this.credentials.apiBaseUrl ?? 'https://api.twilio.com').replace(/\/+$/u, '');
    const response = await this.fetchImpl(`${base}/2010-04-01/Accounts/${accountSid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: message.to, From: message.from, Body: message.body }).toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { code?: number; message?: string };
      throw new TwilioApiError(response.status, body.code ?? null, body.message ?? 'message not sent');
    }
  }
}
