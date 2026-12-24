import { type CallRecorder } from '../../application/ports.js';
import { TwilioApiError, type TwilioCredentials } from './twilio-rest-caller.js';

/**
 * Starts a two-channel recording of a call in progress (ADR 0027): `POST .../Calls/{sid}/Recordings.json`.
 * Each side of the leg gets its own channel, so the demo video can mix Hablo and the other side cleanly.
 * https://www.twilio.com/docs/voice/api/recording#create-a-recording-resource
 */
export class TwilioCallRecorder implements CallRecorder {
  constructor(
    private readonly credentials: TwilioCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async start(callSid: string): Promise<void> {
    const { accountSid, authToken } = this.credentials;
    const base = (this.credentials.apiBaseUrl ?? 'https://api.twilio.com').replace(/\/+$/u, '');
    const response = await this.fetchImpl(
      `${base}/2010-04-01/Accounts/${accountSid}/Calls/${encodeURIComponent(callSid)}/Recordings.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ RecordingChannels: 'dual', RecordingTrack: 'both' }).toString(),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { code?: number; message?: string };
      throw new TwilioApiError(response.status, body.code ?? null, body.message ?? 'recording not started');
    }
  }
}
