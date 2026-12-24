import { type OutboundCaller, type PlaceCallRequest } from '../../application/ports.js';

export interface TwilioCredentials {
  readonly accountSid: string;
  readonly authToken: string;
  readonly apiBaseUrl?: string;
}

export class TwilioApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | null,
    detail: string,
  ) {
    super(`Twilio API ${status}${code === null ? '' : ` (code ${code})`}: ${detail}`);
    this.name = 'TwilioApiError';
  }
}

/**
 * Outbound calls through Twilio's REST API (`POST /2010-04-01/Accounts/{sid}/Calls.json`).
 * The callee's answer hits our signed voice webhook, which connects ConversationRelay; the final status
 * comes back on the status callback. Answering machine detection fills `AnsweredBy` on the webhook.
 * https://www.twilio.com/docs/voice/api/call-resource#create-a-call-resource
 */
export class TwilioRestCaller implements OutboundCaller {
  constructor(
    private readonly credentials: TwilioCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async placeCall(request: PlaceCallRequest): Promise<{ readonly callSid: string }> {
    const { accountSid, authToken } = this.credentials;
    const base = (this.credentials.apiBaseUrl ?? 'https://api.twilio.com').replace(/\/+$/u, '');
    const form = new URLSearchParams({
      To: request.to,
      From: request.from,
      Url: request.answerUrl,
      Method: 'POST',
      StatusCallback: request.statusCallbackUrl,
      StatusCallbackMethod: 'POST',
      Timeout: String(request.timeoutSeconds),
      TimeLimit: String(request.timeLimitSeconds),
    });
    if (request.machineDetection)
      form.set('MachineDetection', request.leaveMessage === true ? 'DetectMessageEnd' : 'Enable');

    const response = await this.fetchImpl(`${base}/2010-04-01/Accounts/${accountSid}/Calls.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      sid?: string;
      code?: number;
      message?: string;
    };
    if (!response.ok || typeof body.sid !== 'string') {
      throw new TwilioApiError(response.status, body.code ?? null, body.message ?? 'no call sid returned');
    }
    return { callSid: body.sid };
  }
}
