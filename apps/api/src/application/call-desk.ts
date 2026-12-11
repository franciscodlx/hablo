import { guessLanguageFromNumber, type LanguageCode } from '../domain/language.js';
import { failMission, type Mission } from '../domain/mission.js';
import { outboundOpening, phrasesFor } from '../domain/phrases.js';
import { CallSession, type CallSessionOptions, type TurnSample } from './call-session.js';
import { intakePrompt } from './intake-prompt.js';
import { type MissionDispatcher } from './mission-dispatcher.js';
import { missionPrompt } from './mission-prompt.js';
import {
  type CallChannel,
  type Clock,
  type IdGenerator,
  type LanguageModel,
  type Logger,
  type MissionRepository,
  type SessionPurpose,
  type TicketStore,
} from './ports.js';
import { DEMO_CLINIC, receptionistPrompt } from './receptionist.js';
import { endCallTool } from './tools/common-tools.js';
import { intakeTools } from './tools/intake-tools.js';
import { missionTools } from './tools/mission-tools.js';
import { type Tool, ToolBox } from './tools/tool.js';

export interface CallDeskDependencies {
  readonly model: LanguageModel;
  readonly missions: MissionRepository;
  readonly tickets: TicketStore;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly maxConcurrentCalls: number;
  /** Dials confirmed missions when their intake call ends. Absent: missions are only recorded. */
  readonly dispatcher?: MissionDispatcher;
  readonly onTurn?: (sample: TurnSample) => void;
  readonly wait?: (ms: number) => Promise<void>;
}

export interface IncomingCall {
  readonly callSid: string;
  readonly from: string;
}

/** How to answer a call: connect it to the relay, or end it with a short message (or none). */
export type AnswerPlan =
  | {
      readonly kind: 'connect';
      readonly ticket: string;
      readonly language: LanguageCode;
      /** `welcomeGreeting` played by ConversationRelay on connect; `null` to wait for the other side. */
      readonly greeting: string | null;
    }
  | { readonly kind: 'busy'; readonly language: LanguageCode; readonly message: string }
  | { readonly kind: 'hangup' };

export interface RelaySetup {
  readonly callSid: string;
  readonly from: string;
  readonly ticket: string | undefined;
}

export type OpenResult =
  | { readonly ok: true; readonly session: CallSession; readonly purpose: SessionPurpose }
  | { readonly ok: false; readonly reason: 'invalid-ticket' | 'busy' | 'mission-unavailable' };

/** `AnsweredBy` values (Twilio answering machine detection) that mean no human picked up. */
const MACHINE = /^(machine|fax)/u;

interface Profile {
  readonly language: LanguageCode;
  readonly greeting: string;
  readonly greetingBy: 'relay' | 'session';
  readonly tools: readonly Tool[];
  readonly systemPrompt: CallSessionOptions['systemPrompt'];
}

/**
 * The front desk of Hablo: answers every call (webhooks) and opens its live session (relay socket).
 * Three kinds of session: the intake (someone asks Hablo to call), the mission (Hablo calls the target),
 * and the demo receptionist. It enforces the concurrency cap, and dials a confirmed mission as soon as
 * its intake call ends.
 */
export class CallDesk {
  private readonly active = new Map<string, SessionPurpose>();

  constructor(private readonly deps: CallDeskDependencies) {}

  get activeCalls(): number {
    return this.active.size;
  }

  /** Someone calls Hablo's number. */
  answer(call: IncomingCall): AnswerPlan {
    const language = guessLanguageFromNumber(call.from);
    const phrases = phrasesFor(language);
    if (this.atCapacity(call.callSid)) return { kind: 'busy', language, message: phrases.busy };
    return this.connect(call.callSid, { kind: 'intake' }, language, phrases.greeting);
  }

  /** The target of a mission answered Hablo's outbound call. */
  async answerMission(call: {
    readonly callSid: string;
    readonly missionId: string;
    readonly answeredBy: string | undefined;
  }): Promise<AnswerPlan> {
    const { missions, clock, logger } = this.deps;
    const mission = await missions.findById(call.missionId);
    if (mission?.status !== 'calling') {
      logger.warn(
        { callSid: call.callSid, missionId: call.missionId },
        'outbound answer for an inactive mission',
      );
      return { kind: 'hangup' };
    }
    if (call.answeredBy !== undefined && MACHINE.test(call.answeredBy)) {
      await missions.save(failMission(mission, 'voicemail', clock.now()));
      logger.info({ missionId: mission.id, answeredBy: call.answeredBy }, 'mission reached a machine');
      return { kind: 'hangup' };
    }
    if (this.atCapacity(call.callSid)) {
      await missions.save(failMission(mission, 'hablo-busy', clock.now()));
      return { kind: 'hangup' };
    }
    return this.connect(
      call.callSid,
      { kind: 'mission', missionId: mission.id },
      mission.targetLanguage,
      null,
    );
  }

  /** Someone (usually Hablo itself, in demo mode) calls the demo receptionist's number. */
  answerReceptionist(call: IncomingCall): AnswerPlan {
    if (this.atCapacity(call.callSid)) return { kind: 'hangup' };
    return this.connect(call.callSid, { kind: 'receptionist' }, 'en-US', DEMO_CLINIC.greeting);
  }

  async open(setup: RelaySetup, channel: CallChannel): Promise<OpenResult> {
    const purpose = setup.ticket === undefined ? null : this.deps.tickets.redeem(setup.ticket, setup.callSid);
    if (purpose === null) {
      this.deps.logger.warn({ callSid: setup.callSid }, 'relay rejected: invalid ticket');
      return { ok: false, reason: 'invalid-ticket' };
    }
    if (this.atCapacity(setup.callSid)) return { ok: false, reason: 'busy' };
    const profile = await this.profile(purpose, setup.from);
    if (profile === null) return { ok: false, reason: 'mission-unavailable' };

    this.active.set(setup.callSid, purpose);
    return { ok: true, session: this.session(setup.callSid, setup.from, profile, channel), purpose };
  }

  /**
   * A receptionist session outside any phone call, for the simulated phone network (ADR 0008): it plays
   * the callee in-process. No ticket, no capacity slot.
   */
  openLocalReceptionist(channel: CallChannel): CallSession {
    return this.session('CAlocal-receptionist', '+10000000000', this.receptionistProfile(), channel);
  }

  private session(callSid: string, from: string, profile: Profile, channel: CallChannel): CallSession {
    return new CallSession({
      call: {
        callSid,
        callerPhone: from,
        language: profile.language,
        greeting: profile.greeting,
        greetingBy: profile.greetingBy,
      },
      model: this.deps.model,
      tools: new ToolBox(profile.tools),
      channel,
      clock: this.deps.clock,
      logger: this.deps.logger,
      systemPrompt: profile.systemPrompt,
      ...(this.deps.onTurn === undefined ? {} : { onTurn: this.deps.onTurn }),
      ...(this.deps.wait === undefined ? {} : { wait: this.deps.wait }),
    });
  }

  /** The relay socket of `callSid` closed. An intake that confirmed a mission triggers the outbound call. */
  async release(callSid: string): Promise<Mission | null> {
    const purpose = this.active.get(callSid);
    this.active.delete(callSid);
    if (purpose?.kind !== 'intake' || this.deps.dispatcher === undefined) return null;
    return this.deps.dispatcher.afterIntake(callSid);
  }

  private connect(
    callSid: string,
    purpose: SessionPurpose,
    language: LanguageCode,
    greeting: string | null,
  ): AnswerPlan {
    return { kind: 'connect', ticket: this.deps.tickets.issue(callSid, purpose), language, greeting };
  }

  private atCapacity(callSid: string): boolean {
    const full = this.active.size >= this.deps.maxConcurrentCalls;
    if (full) this.deps.logger.warn({ callSid, active: this.active.size }, 'call rejected: at capacity');
    return full;
  }

  private async profile(purpose: SessionPurpose, from: string): Promise<Profile | null> {
    switch (purpose.kind) {
      case 'intake': {
        const language = guessLanguageFromNumber(from);
        return {
          language,
          greeting: phrasesFor(language).greeting,
          greetingBy: 'relay',
          tools: intakeTools(this.deps),
          systemPrompt: intakePrompt,
        };
      }
      case 'mission': {
        const mission = await this.deps.missions.findById(purpose.missionId);
        if (mission?.status !== 'calling') return null;
        return {
          language: mission.targetLanguage,
          greeting: outboundOpening(mission.targetLanguage, mission.requesterName),
          greetingBy: 'session',
          tools: missionTools({
            missionId: mission.id,
            missions: this.deps.missions,
            clock: this.deps.clock,
          }),
          systemPrompt: ({ now }) => missionPrompt(mission, now),
        };
      }
      case 'receptionist':
        return this.receptionistProfile();
    }
  }

  private receptionistProfile(): Profile {
    return {
      language: 'en-US',
      greeting: DEMO_CLINIC.greeting,
      greetingBy: 'relay',
      tools: [endCallTool()],
      systemPrompt: ({ now }) => receptionistPrompt(now),
    };
  }
}
