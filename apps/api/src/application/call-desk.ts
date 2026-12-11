import { guessLanguageFromNumber, type LanguageCode } from '../domain/language.js';
import { phrasesFor } from '../domain/phrases.js';
import { CallSession, type TurnSample } from './call-session.js';
import { intakePrompt } from './intake-prompt.js';
import {
  type CallChannel,
  type Clock,
  type IdGenerator,
  type LanguageModel,
  type Logger,
  type MissionRepository,
  type TicketStore,
} from './ports.js';
import { intakeTools } from './tools/intake-tools.js';
import { ToolBox } from './tools/tool.js';

export interface CallDeskDependencies {
  readonly model: LanguageModel;
  readonly missions: MissionRepository;
  readonly tickets: TicketStore;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly maxConcurrentCalls: number;
  readonly onTurn?: (sample: TurnSample) => void;
  readonly wait?: (ms: number) => Promise<void>;
}

export interface IncomingCall {
  readonly callSid: string;
  readonly from: string;
}

/** How to answer an incoming call: connect it to the relay, or turn it away politely. */
export type AnswerPlan =
  | {
      readonly kind: 'connect';
      readonly ticket: string;
      readonly language: LanguageCode;
      readonly greeting: string;
    }
  | { readonly kind: 'busy'; readonly language: LanguageCode; readonly message: string };

export interface RelaySetup {
  readonly callSid: string;
  readonly from: string;
  readonly ticket: string | undefined;
}

export type OpenResult =
  | { readonly ok: true; readonly session: CallSession }
  | { readonly ok: false; readonly reason: 'invalid-ticket' | 'busy' };

/**
 * The front desk of Hablo: answers incoming calls (webhook) and opens their live sessions (relay socket).
 * It also enforces the concurrency cap, the first anti-abuse barrier: every live call costs money.
 */
export class CallDesk {
  private readonly active = new Set<string>();

  constructor(private readonly deps: CallDeskDependencies) {}

  get activeCalls(): number {
    return this.active.size;
  }

  answer(call: IncomingCall): AnswerPlan {
    const language = guessLanguageFromNumber(call.from);
    const phrases = phrasesFor(language);
    if (this.active.size >= this.deps.maxConcurrentCalls) {
      this.deps.logger.warn(
        { callSid: call.callSid, active: this.active.size },
        'call rejected: at capacity',
      );
      return { kind: 'busy', language, message: phrases.busy };
    }
    return {
      kind: 'connect',
      ticket: this.deps.tickets.issue(call.callSid),
      language,
      greeting: phrases.greeting,
    };
  }

  open(setup: RelaySetup, channel: CallChannel): OpenResult {
    if (setup.ticket === undefined || !this.deps.tickets.redeem(setup.ticket, setup.callSid)) {
      this.deps.logger.warn({ callSid: setup.callSid }, 'relay rejected: invalid ticket');
      return { ok: false, reason: 'invalid-ticket' };
    }
    if (this.active.size >= this.deps.maxConcurrentCalls) return { ok: false, reason: 'busy' };
    const language = guessLanguageFromNumber(setup.from);
    this.active.add(setup.callSid);
    const session = new CallSession({
      call: {
        callSid: setup.callSid,
        callerPhone: setup.from,
        language,
        greeting: phrasesFor(language).greeting,
      },
      model: this.deps.model,
      tools: new ToolBox(intakeTools(this.deps)),
      channel,
      clock: this.deps.clock,
      logger: this.deps.logger,
      systemPrompt: intakePrompt,
      ...(this.deps.onTurn === undefined ? {} : { onTurn: this.deps.onTurn }),
      ...(this.deps.wait === undefined ? {} : { wait: this.deps.wait }),
    });
    return { ok: true, session };
  }

  release(callSid: string): void {
    this.active.delete(callSid);
  }
}
