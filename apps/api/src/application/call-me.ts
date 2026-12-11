import { timingSafeEqual } from 'node:crypto';

import { type LanguageCode } from '../domain/language.js';
import { isHighRiskDestination, maskPhone, normalizePhone } from '../domain/phone.js';
import { SlidingWindowLimiter } from '../domain/rate-limit.js';
import { type Clock, type Logger, type OutboundCaller } from './ports.js';
import { type CallMeRequest, type CallMeResult } from './web-ports.js';

export interface CallMeSettings {
  /** Shared with judges in the submission (the rules allow test credentials). Empty: feature off. */
  readonly accessCode: string;
  readonly from: string;
  readonly allowedPrefixes: readonly string[];
  readonly habloNumbers: readonly string[];
  readonly answerUrl: (language: LanguageCode) => string;
  readonly statusCallbackUrl: string;
  readonly ringTimeoutSeconds: number;
  readonly timeLimitSeconds: number;
  /** Calls across everyone per 24 hours. */
  readonly dailyLimit: number;
}

const HOUR = 60 * 60 * 1000;

/**
 * "Call me" (ADR 0015): Hablo phones a number typed on the web page and starts the intake, so judges can
 * try it without dialing. Guarded by an access code, country rules and rate limits per IP and per number:
 * this endpoint makes Twilio place real calls.
 */
export class CallMe {
  private readonly perIp = new SlidingWindowLimiter(3, HOUR);
  private readonly perNumber = new SlidingWindowLimiter(2, 24 * HOUR);
  /** Whatever the IPs and numbers, a day of "call me" stays bounded (ADR 0017). */
  private readonly perDay: SlidingWindowLimiter;

  constructor(
    private readonly deps: {
      readonly caller: OutboundCaller;
      readonly clock: Clock;
      readonly logger: Logger;
      readonly settings: CallMeSettings;
    },
  ) {
    this.perDay = new SlidingWindowLimiter(deps.settings.dailyLimit, 24 * HOUR);
  }

  get enabled(): boolean {
    return this.deps.settings.accessCode !== '';
  }

  async request(input: CallMeRequest): Promise<CallMeResult> {
    const { settings, clock, logger } = this.deps;
    if (!this.enabled) return { ok: false, reason: 'disabled' };
    if (!sameCode(input.code, settings.accessCode)) return { ok: false, reason: 'bad-code' };
    const phone = normalizePhone(input.phone);
    if (phone === null) return { ok: false, reason: 'bad-number' };
    if (
      settings.habloNumbers.includes(phone) ||
      isHighRiskDestination(phone) ||
      !settings.allowedPrefixes.some((prefix) => phone.startsWith(prefix))
    )
      return { ok: false, reason: 'not-allowed' };
    const now = clock.now().getTime();
    if (
      !this.perIp.allow(input.ip, now) ||
      !this.perNumber.allow(phone, now) ||
      !this.perDay.allow('all', now)
    )
      return { ok: false, reason: 'too-many' };
    try {
      const { callSid } = await this.deps.caller.placeCall({
        leg: 'intake',
        to: phone,
        from: settings.from,
        answerUrl: settings.answerUrl(input.language),
        statusCallbackUrl: settings.statusCallbackUrl,
        timeoutSeconds: settings.ringTimeoutSeconds,
        timeLimitSeconds: settings.timeLimitSeconds,
        machineDetection: false,
      });
      logger.info({ to: maskPhone(phone), callSid }, 'call-me placed');
      return { ok: true, callSid };
    } catch (error) {
      logger.error({ err: error instanceof Error ? error.message : String(error) }, 'call-me failed');
      return { ok: false, reason: 'failed' };
    }
  }
}

function sameCode(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
