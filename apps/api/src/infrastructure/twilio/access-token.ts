import { createHmac } from 'node:crypto';

import { type VoiceTokens } from '../../application/web-ports.js';

export interface AccessTokenSettings {
  readonly accountSid: string;
  readonly apiKeySid: string;
  readonly apiKeySecret: string;
  /** TwiML App whose Voice URL is Hablo's voice webhook. */
  readonly outgoingApplicationSid: string;
  readonly ttlSeconds?: number;
}

const base64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url');

/**
 * Twilio Access Tokens for the Voice JS SDK (ADR 0015): a JWT signed with an API key secret (HS256),
 * `cty: twilio-fpa;v=1`, with a voice grant to call Hablo's TwiML App and to receive incoming calls
 * (consults and callbacks ring the browser).
 * https://www.twilio.com/docs/iam/access-tokens
 */
export class TwilioVoiceTokens implements VoiceTokens {
  constructor(
    private readonly settings: AccessTokenSettings,
    private readonly now: () => number = Date.now,
  ) {}

  issue(identity: string): { readonly token: string; readonly expiresInSeconds: number } {
    const ttl = this.settings.ttlSeconds ?? 3600;
    const iat = Math.floor(this.now() / 1000);
    const header = { alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' };
    const payload = {
      jti: `${this.settings.apiKeySid}-${iat}`,
      iss: this.settings.apiKeySid,
      sub: this.settings.accountSid,
      iat,
      exp: iat + ttl,
      grants: {
        identity,
        voice: {
          incoming: { allow: true },
          outgoing: { application_sid: this.settings.outgoingApplicationSid },
        },
      },
    };
    const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
    const signature = createHmac('sha256', this.settings.apiKeySecret).update(unsigned).digest('base64url');
    return { token: `${unsigned}.${signature}`, expiresInSeconds: ttl };
  }
}
