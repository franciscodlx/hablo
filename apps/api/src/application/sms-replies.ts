import { chooseTime, chosenTimeZone, localClockText } from '../domain/chosen-time.js';
import { guessLanguageFromNumber, languageName } from '../domain/language.js';
import { cancelMission, chooseCallTime, type Mission } from '../domain/mission.js';
import { maskPhone } from '../domain/phone.js';
import { smsReplyWords, whenWords } from '../domain/phrases.js';
import { SlidingWindowLimiter } from '../domain/rate-limit.js';
import { type LiveFeed } from './live.js';
import {
  type Clock,
  type LanguageModel,
  type Logger,
  type MissionRepository,
  type ToolSpec,
} from './ports.js';

/** Marks the reply prompt; the offline rule brain recognizes it. */
export const SMS_REPLY_HEADING = 'TEXT REPLY TO A PENDING CALL';

/**
 * Words Twilio itself handles on long codes (Advanced Opt-Out): it answers them and stops or restarts
 * messages to that number. Hablo never replies to them. `CANCEL` is one of them: it also cancels the
 * pending call, since that is clearly what someone replying "CANCEL" to Hablo's text wants.
 */
const OPT_OUT = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'END', 'QUIT', 'CANCEL', 'REVOKE', 'OPTOUT']);
const TWILIO_KEYWORDS = new Set([...OPT_OUT, 'START', 'YES', 'UNSTOP', 'HELP', 'INFO']);
/** Plain cancel words in every language Hablo speaks: no model needed. */
const CANCEL_WORDS =
  /^(cancel(ar)?( (the )?call| la llamada| a liga[cç][aã]o)?|anular|annuler|canc[eé]lal[ao])[.!]*$/iu;

const TOOLS: readonly ToolSpec[] = [
  {
    name: 'cancel_pending',
    description: 'The person wants the pending call cancelled.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'reschedule_pending',
    description: 'The person wants the call at another time.',
    inputSchema: {
      type: 'object',
      properties: {
        localTime: { type: 'string', description: 'Date and time where the call rings, YYYY-MM-DDTHH:MM.' },
      },
      required: ['localTime'],
    },
  },
  {
    name: 'not_understood',
    description: 'The text is neither a cancellation nor a time.',
    inputSchema: { type: 'object', properties: {} },
  },
];

export interface IncomingSms {
  readonly from: string;
  readonly to: string;
  readonly body: string;
}

/**
 * Replies to Hablo's texts (ADR 0023): someone answers the retry SMS with CANCELAR or a new time
 * ("mañana 7"). Only their own most recent pending call can change, nothing is ever dialed from a text,
 * and the answer goes back as a text (TwiML `<Message>`), or nothing for Twilio's own keywords.
 */
export class SmsReplies {
  private readonly limiter = new SlidingWindowLimiter(10, 60 * 60 * 1000);

  constructor(
    private readonly deps: {
      readonly missions: MissionRepository;
      readonly model: LanguageModel;
      readonly clock: Clock;
      readonly logger: Logger;
      readonly feed?: LiveFeed;
      readonly timeoutMs?: number;
    },
  ) {}

  /** The text to send back, or `null` for no reply. Never throws: a broken reply must not 500 Twilio. */
  async receive(sms: IncomingSms): Promise<string | null> {
    const { missions, clock, logger } = this.deps;
    const body = sms.body.trim().slice(0, 300);
    const keyword = body.toUpperCase();
    if (!this.limiter.allow(sms.from, clock.now().getTime())) {
      logger.warn({ from: maskPhone(sms.from) }, 'text reply rate limited');
      return null;
    }
    try {
      const [pending] = await missions.pendingFor(sms.from);
      if (pending !== undefined) this.publish(pending, body, 'in');
      if (TWILIO_KEYWORDS.has(keyword)) {
        if (keyword === 'CANCEL' && pending !== undefined) await missions.save(cancelMission(pending));
        logger.info({ from: maskPhone(sms.from), keyword }, 'text reply: Twilio keyword');
        return null;
      }
      if (pending === undefined)
        return smsReplyWords(guessLanguageFromNumber(sms.from), { kind: 'nothing-pending' });
      const reply = await this.act(pending, body);
      this.publish(pending, reply, 'out');
      return reply;
    } catch (error) {
      logger.error({ err: error instanceof Error ? error.message : String(error) }, 'text reply failed');
      return null;
    }
  }

  private async act(mission: Mission, body: string): Promise<string> {
    const { missions, clock, logger } = this.deps;
    const language = mission.requesterLanguage;
    const words = (reply: Parameters<typeof smsReplyWords>[1]): string => smsReplyWords(language, reply);
    const intent = CANCEL_WORDS.test(body)
      ? { kind: 'cancel' as const }
      : await this.interpret(mission, body);
    logger.info({ missionId: mission.id, intent: intent.kind }, 'text reply');
    switch (intent.kind) {
      case 'cancel':
        await missions.save(cancelMission(mission));
        return words({ kind: 'cancelled', targetName: mission.targetName });
      case 'reschedule': {
        const place = { targetPhone: mission.targetPhone, callerPhone: mission.requesterPhone };
        const chosen = chooseTime(intent.localTime, place, clock.now());
        if (!chosen.ok) return words({ kind: 'bad-time' });
        await missions.save(chooseCallTime(mission, chosen.at));
        const when = whenWords(language, chosen.at, mission.requesterPhone, mission.targetPhone);
        return words({ kind: 'moved', targetName: mission.targetName, when });
      }
      case 'unknown':
        return words({ kind: 'not-understood' });
    }
  }

  /** What the person means, asked to the model with tools. Times out to "not understood". */
  private async interpret(
    mission: Mission,
    body: string,
  ): Promise<{ kind: 'cancel' } | { kind: 'reschedule'; localTime: string } | { kind: 'unknown' }> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.deps.timeoutMs ?? 8000);
    try {
      const events = this.deps.model.respond(
        {
          system: replyPrompt(mission, this.deps.clock.now()),
          messages: [{ role: 'user', text: body }],
          tools: TOOLS,
        },
        controller.signal,
      );
      for await (const event of events) {
        if (event.type !== 'tool-call') continue;
        const { name, arguments: args } = event.call;
        if (name === 'cancel_pending') return { kind: 'cancel' };
        if (name === 'reschedule_pending' && typeof args['localTime'] === 'string')
          return { kind: 'reschedule', localTime: args['localTime'] };
        return { kind: 'unknown' };
      }
      return { kind: 'unknown' };
    } catch {
      return { kind: 'unknown' };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private publish(mission: Mission, body: string, direction: 'in' | 'out'): void {
    this.deps.feed?.publish({
      type: 'sms',
      conversationId: mission.callSid,
      body,
      direction,
      at: this.deps.clock.now().toISOString(),
    });
  }
}

function replyPrompt(mission: Mission, now: Date): string {
  const zone = chosenTimeZone(mission.targetPhone, mission.requesterPhone);
  return `${SMS_REPLY_HEADING}
Hablo, an AI phone assistant, texted this person: their call to ${mission.targetName} is waiting for a later try. They replied by text. Decide what they want and call exactly one tool:
- cancel_pending: they want the call cancelled.
- reschedule_pending: they want it at another time. localTime is the date and time where the call rings, YYYY-MM-DDTHH:MM. "7" or "7am" means 07:00; "tomorrow" is the day after the local date below.
- not_understood: anything else.
The text may be in any language (${languageName(mission.requesterLanguage)} is likely).
Local time there now: ${localClockText(now, zone)}.`;
}
