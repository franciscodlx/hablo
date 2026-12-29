import {
  guessLanguageFromNumber,
  languageName,
  type LanguageCode,
  matchLanguage,
} from '../domain/language.js';
import { failMission, type Mission, openConsult } from '../domain/mission.js';
import {
  callbackOpening,
  consultOpening,
  outboundOpening,
  pendingGreeting,
  phrasesFor,
  voicemailResult,
  welcomeBack,
  whenWords,
} from '../domain/phrases.js';
import { type CallerProfile, callerIsVerified, canManagePending, isStale } from '../domain/caller-memory.js';
import { chosenTimeZone, localClockText } from '../domain/chosen-time.js';
import { isTextClient } from '../domain/phone.js';
import { CallSession, type CallSessionOptions, type TurnSample } from './call-session.js';
import { type ConsultBroker, relayAnswerTool } from './consult-broker.js';
import { callbackPrompt, consultPrompt, simulatedCallerPrompt } from './follow-up-prompts.js';
import { intakePrompt, type PendingCall } from './intake-prompt.js';
import { type LiveFeed, type LiveLeg } from './live.js';
import { type MissionDispatcher } from './mission-dispatcher.js';
import { missionPrompt } from './mission-prompt.js';
import {
  type CallChannel,
  type CallerMemory,
  type CallRecorder,
  type Clock,
  type IdGenerator,
  type LanguageModel,
  type Logger,
  type MissionRepository,
  type OutboundLeg,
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
  /** Dials missions and follow-ups. Absent: missions are only recorded. */
  readonly dispatcher?: MissionDispatcher;
  /** Live consults during mission calls (ADR 0011). Absent: Hablo cannot ask the caller mid-call. */
  readonly broker?: ConsultBroker;
  /** The live view (ADR 0014). */
  readonly feed?: LiveFeed;
  /** Returning callers (ADR 0019). Absent: Hablo remembers nobody. */
  readonly memory?: CallerMemory;
  readonly onTurn?: (sample: TurnSample) => void;
  readonly onInterrupt?: () => void;
  readonly wait?: (ms: number) => Promise<void>;
  /** The mission leg's quiet-line nudge after Hablo's words were heard (ADR 0026); default 8 s. */
  readonly quietNudgeMs?: number;
  /** Consult and callback: Hablo goes on this long after its greeting was heard (ADR 0026); default 1.2 s. */
  readonly afterGreetingMs?: number;
  /** `RECORD_CALLS` (ADR 0027): records every real leg except the demo receptionist's side. */
  readonly recorder?: CallRecorder;
}

export interface IncomingCall {
  readonly callSid: string;
  readonly from: string;
  /** Present when Hablo placed the call ("call me", ADR 0015): the caller is then `to`. */
  readonly to?: string;
  readonly direction?: string;
  /** Language chosen on the web page (`lang` parameter of browser calls). */
  readonly language?: string;
  /** Twilio's STIR/SHAKEN verification of the caller ID (`StirVerstat`). */
  readonly stirVerstat?: string;
}

/** How to answer a call: connect it to the relay, or end it with a short message (or none). */
/** The consult line is quiet after Hablo's greeting or question (ADR 0026). */
const CONSULT_QUIET_NOTE =
  'The caller has picked up and heard your greeting but has not spoken. If you have not asked your question yet, ask it now in one short sentence. If you already asked, repeat it briefly.';
/** The callback line is quiet after Hablo's greeting (ADR 0026). */
const CALLBACK_QUIET_NOTE =
  'The caller has picked up and heard your greeting but has not spoken. If you have not told them the result yet, tell it now. Otherwise ask briefly whether they have any question.';

export type AnswerPlan =
  | {
      readonly kind: 'connect';
      readonly ticket: string;
      readonly language: LanguageCode;
      /** `welcomeGreeting` played by ConversationRelay on connect; `null` to wait for the other side. */
      readonly greeting: string | null;
      /**
       * Hablo is calling the person it works for (consult, callback). They answer with a reflexive
       * "¿Bueno?" or "Hola" that used to cut Hablo off mid-sentence, so they heard nothing and hung up
       * (ADR 0026): the greeting plays whole and only longer, confident speech interrupts.
       */
      readonly toCaller?: boolean;
    }
  | { readonly kind: 'busy'; readonly language: LanguageCode; readonly message: string }
  /** Leave a message after the beep, then hang up (a result callback that reached voicemail, ADR 0026). */
  | { readonly kind: 'message'; readonly language: LanguageCode; readonly message: string }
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
  /** The intake CallSid this session belongs to: the live view groups every leg under it. */
  readonly conversationId: string;
  readonly leg: LiveLeg | null;
  readonly callerPhone: string;
  readonly language: LanguageCode;
  readonly greeting: string;
  readonly greetingBy: 'relay' | 'session';
  readonly tools: readonly Tool[];
  readonly systemPrompt: CallSessionOptions['systemPrompt'];
  readonly digitMode?: 'until-pound' | 'single';
  /** The mission leg: waiting for the caller's answer to a consult (ADR 0026). */
  readonly holding?: () => Promise<boolean>;
}

/**
 * The front desk of Hablo: answers every call (webhooks) and opens its live session (relay socket).
 * Session kinds: the intake (someone asks Hablo to call), the three outbound legs of a mission (the
 * target, a consult with the caller, the result callback) and the demo receptionist. It enforces the
 * concurrency cap and reacts when sessions end (dial the mission, tell the caller the result…).
 */
interface ActiveCall {
  readonly purpose: SessionPurpose;
  readonly conversationId: string;
  readonly leg: LiveLeg | null;
}

export class CallDesk {
  private readonly active = new Map<string, ActiveCall>();
  private draining = false;

  constructor(private readonly deps: CallDeskDependencies) {}

  get activeCalls(): number {
    return this.active.size;
  }

  get isDraining(): boolean {
    return this.draining;
  }

  /**
   * Before a deploy or restart (ADR 0016): new callers hear "busy", while calls in progress, and the
   * outbound legs of their missions, carry on until they end.
   */
  startDraining(): void {
    this.draining = true;
  }

  /** Someone calls Hablo (phone or browser), or answers the call Hablo placed for them ("call me"). */
  async answer(call: IncomingCall): Promise<AnswerPlan> {
    // "Call me": Hablo placed the call, so the caller is the number it dialed (`to`).
    const dialed = call.direction?.startsWith('outbound') === true ? call.to : undefined;
    const placedByHablo = dialed !== undefined;
    const callerPhone = dialed ?? call.from;
    const verified = callerIsVerified({ callerPhone, stirVerstat: call.stirVerstat, placedByHablo });
    const memory = verified ? await this.recall(callerPhone) : null;
    const chosen = call.language === undefined ? null : matchLanguage(call.language);
    const language = chosen ?? memory?.language ?? guessLanguageFromNumber(callerPhone);
    const phrases = phrasesFor(language);
    if (this.draining) {
      this.deps.logger.warn({ callSid: call.callSid }, 'call rejected: draining');
      return { kind: 'busy', language, message: phrases.busy };
    }
    if (this.atCapacity(call.callSid)) return { kind: 'busy', language, message: phrases.busy };
    const pending = await this.pending(callerPhone, verified, language);
    const greeting = greetingFor(language, memory, pending);
    return this.connect(
      call.callSid,
      { kind: 'intake', callerPhone, language, ...(verified ? { verified: true } : {}) },
      language,
      greeting,
    );
  }

  /**
   * The caller's calls waiting for a later try (ADR 0022), if they may manage them. Never fails the call.
   */
  private async pending(
    callerPhone: string,
    verified: boolean,
    language: LanguageCode,
  ): Promise<readonly PendingCall[]> {
    if (!canManagePending(callerPhone, verified)) return [];
    try {
      const now = this.deps.clock.now();
      const missions = await this.deps.missions.pendingFor(callerPhone);
      return missions.map((mission) => ({
        missionId: mission.id,
        targetName: mission.targetName,
        when: whenWords(language, new Date(mission.nextAttemptAt ?? now), callerPhone, mission.targetPhone),
        localNow: localClockText(now, chosenTimeZone(mission.targetPhone, callerPhone)),
        reason: mission.failure ?? 'scheduled',
      }));
    } catch (error) {
      this.deps.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'pending calls unavailable',
      );
      return [];
    }
  }

  /** The caller's memory, unless there is none, it expired, or memory is off. Never fails the call. */
  private async recall(phone: string): Promise<CallerProfile | null> {
    const memory = this.deps.memory;
    if (memory === undefined) return null;
    try {
      const profile = await memory.recall(phone);
      if (profile === null) return null;
      if (isStale(profile, this.deps.clock.now())) {
        await memory.forget(phone);
        return null;
      }
      return profile;
    } catch (error) {
      this.deps.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'memory unavailable',
      );
      return null;
    }
  }

  /**
   * One of Hablo's outbound calls was answered. Outbound calls never use a welcome greeting: Hablo
   * waits for the other side to speak, then says its fixed opening (ADR 0009).
   */
  async answerOutbound(call: {
    readonly callSid: string;
    readonly missionId: string;
    readonly leg: OutboundLeg;
    readonly answeredBy: string | undefined;
  }): Promise<AnswerPlan> {
    const { missions, clock, logger } = this.deps;
    const mission = await missions.findById(call.missionId);
    if (mission === null || !legIsActive(mission, call.leg)) {
      logger.warn(
        { callSid: call.callSid, missionId: call.missionId, leg: call.leg },
        'outbound answer for an inactive leg',
      );
      return { kind: 'hangup' };
    }
    const machine = call.answeredBy !== undefined && MACHINE.test(call.answeredBy);
    // The result reached the caller's voicemail after its greeting: leave it as a message (ADR 0026).
    if (call.leg === 'callback' && call.answeredBy?.startsWith('machine_end') === true) {
      logger.info({ missionId: mission.id, answeredBy: call.answeredBy }, 'result left on voicemail');
      return {
        kind: 'message',
        language: mission.requesterLanguage,
        message: voicemailResult(mission.requesterLanguage, mission),
      };
    }
    if (machine || this.atCapacity(call.callSid)) {
      logger.info(
        { missionId: mission.id, leg: call.leg, answeredBy: call.answeredBy },
        'outbound leg not connected',
      );
      if (call.leg === 'mission') {
        const reason = machine ? 'voicemail' : 'hablo-busy';
        // Tried again later when there is a dispatcher (ADR 0021); otherwise the mission just fails.
        if (this.deps.dispatcher === undefined)
          await missions.save(failMission(mission, reason, clock.now()));
        else await this.deps.dispatcher.tryFailed(mission.id, reason);
      }
      if (call.leg === 'consult') await this.deps.broker?.unreachable(mission.id, call.callSid);
      return { kind: 'hangup' };
    }
    const language = call.leg === 'mission' ? mission.targetLanguage : mission.requesterLanguage;
    // The person Hablo calls back hears Hablo first, the moment they pick up (ADR 0026): waiting for
    // their "¿Bueno?" left a callback silent when the line did not carry it. The clinic leg still waits
    // for the other side, which speaks first (a menu, a greeting).
    const greeting =
      call.leg === 'consult'
        ? consultOpening(mission.requesterLanguage, mission.requesterName, mission.targetName)
        : call.leg === 'callback'
          ? callbackOpening(mission.requesterLanguage, mission)
          : null;
    return this.connect(
      call.callSid,
      { kind: call.leg, missionId: mission.id },
      language,
      greeting,
      call.leg !== 'mission',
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
    const profile = await this.profile(purpose, setup.callSid);
    if (profile === null) return { ok: false, reason: 'mission-unavailable' };

    this.active.set(setup.callSid, { purpose, conversationId: profile.conversationId, leg: profile.leg });
    const session = this.session(setup.callSid, profile, channel);
    if (purpose.kind === 'mission') this.deps.broker?.attach(purpose.missionId, session);
    if (purpose.kind === 'consult') this.deps.broker?.lineUp(purpose.missionId);
    this.publishCall(setup.callSid, profile.conversationId, profile.leg, 'started');
    this.record(setup.callSid, profile);
    return { ok: true, session, purpose };
  }

  /**
   * Records a real call leg (ADR 0027). The receptionist's side is the mission leg's other end, already in
   * its two channels; calls by typing never reach Twilio. A failure never touches the call.
   */
  private record(callSid: string, profile: Profile): void {
    const recorder = this.deps.recorder;
    if (recorder === undefined || profile.leg === null || isTextClient(profile.callerPhone)) return;
    recorder.start(callSid).catch((error: unknown) => {
      this.deps.logger.warn(
        { callSid, err: error instanceof Error ? error.message : String(error) },
        'recording not started',
      );
    });
  }

  /**
   * A receptionist session outside any phone call, for the simulated phone network (ADR 0008): it plays
   * the callee in-process. No ticket, no capacity slot.
   */
  openLocalReceptionist(channel: CallChannel): CallSession {
    return this.session('CAlocal-receptionist', this.receptionistProfile(), channel);
  }

  /** The caller, played in-process by the simulated phone network for consults and callbacks. */
  openLocalCaller(channel: CallChannel, language: LanguageCode, name: string | undefined): CallSession {
    const greetings: Readonly<Record<LanguageCode, string>> = {
      'en-US': 'Hello?',
      'es-MX': '¿Bueno?',
      'pt-BR': 'Alô?',
      'fr-FR': 'Allô ?',
    };
    return this.session(
      'CAlocal-caller',
      {
        conversationId: 'CAlocal-caller',
        leg: null,
        callerPhone: '+10000000001',
        language,
        greeting: greetings[language],
        greetingBy: 'relay',
        tools: [endCallTool()],
        systemPrompt: ({ now }) => simulatedCallerPrompt(language, name, now),
      },
      channel,
    );
  }

  /** The relay socket of `callSid` closed: react according to what the session was for. */
  async release(callSid: string): Promise<Mission | null> {
    const call = this.active.get(callSid);
    this.active.delete(callSid);
    if (call !== undefined) this.publishCall(callSid, call.conversationId, call.leg, 'ended');
    const purpose = call?.purpose;
    switch (purpose?.kind) {
      case 'intake':
        return (await this.deps.dispatcher?.afterIntake(callSid)) ?? null;
      case 'mission':
        this.deps.broker?.detach(purpose.missionId);
        await this.deps.dispatcher?.notify(purpose.missionId);
        return null;
      case 'consult':
        this.deps.broker?.lineDown(purpose.missionId);
        await this.deps.broker?.unreachable(purpose.missionId, callSid);
        return null;
      case 'callback':
      case 'receptionist':
      case undefined:
        return null;
    }
  }

  private session(callSid: string, profile: Profile, channel: CallChannel): CallSession {
    const { feed, clock } = this.deps;
    const leg = profile.leg;
    return new CallSession({
      ...(feed === undefined || leg === null
        ? {}
        : {
            onLine: (speaker: 'caller' | 'hablo' | 'note' | 'keys', text: string) => {
              feed.publish({
                type: 'line',
                conversationId: profile.conversationId,
                callSid,
                leg,
                speaker,
                text,
                at: clock.now().toISOString(),
              });
            },
          }),
      call: {
        callSid,
        callerPhone: profile.callerPhone,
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
      ...(profile.digitMode === undefined ? {} : { digitMode: profile.digitMode }),
      endsOnGoodbye: leg === 'intake' || leg === 'consult' || leg === 'callback',
      ...(profile.holding === undefined ? {} : { holding: profile.holding }),
      ...(profile.leg === 'mission'
        ? {
            silentTools: ['press_keys', 'wait_silently'],
            preambleTools: ['report_outcome', 'set_language', 'end_call'],
            quietNudgeMs: this.deps.quietNudgeMs ?? 8000,
          }
        : {}),
      // Preambles Muse sends before a tool (ADR 0026): "Voy a preparar el resumen de tu llamada." before
      // the read-back, "Te escucho — paso tu fecha a la clínica." before the goodbye. Only the rest is said.
      ...(profile.leg === 'intake'
        ? { preambleTools: ['draft_mission', 'confirm_mission', 'set_language', 'end_call'] }
        : {}),
      // end_call always asks for a goodbye in the next round, so a sentence before it is an announcement
      // ("Confirmaré tu horario y colgaré.", 2026-12-29), never the goodbye itself.
      ...(profile.leg === 'consult' ? { preambleTools: ['relay_answer', 'set_language', 'end_call'] } : {}),
      ...(profile.leg === 'callback' ? { preambleTools: ['set_language', 'end_call'] } : {}),
      // Hablo goes on by itself once its greeting has been heard (ADR 0026): what the person said over
      // the greeting ("¿Bueno?") is not delivered, and waiting for more left the line silent.
      ...(profile.leg === 'consult' || profile.leg === 'callback'
        ? {
            afterGreetingMs: this.deps.afterGreetingMs ?? 1200,
            quietNudgeMs: this.deps.quietNudgeMs ?? 8000,
            quietNote: profile.leg === 'consult' ? CONSULT_QUIET_NOTE : CALLBACK_QUIET_NOTE,
          }
        : {}),
      ...(this.deps.onTurn === undefined ? {} : { onTurn: this.deps.onTurn }),
      ...(this.deps.onInterrupt === undefined ? {} : { onInterrupt: this.deps.onInterrupt }),
      ...(this.deps.wait === undefined ? {} : { wait: this.deps.wait }),
    });
  }

  private connect(
    callSid: string,
    purpose: SessionPurpose,
    language: LanguageCode,
    greeting: string | null,
    toCaller = false,
  ): AnswerPlan {
    const ticket = this.deps.tickets.issue(callSid, purpose);
    return toCaller
      ? { kind: 'connect', ticket, language, greeting, toCaller }
      : { kind: 'connect', ticket, language, greeting };
  }

  private publishCall(
    callSid: string,
    conversationId: string,
    leg: LiveLeg | null,
    state: 'started' | 'ended',
  ): void {
    if (leg === null) return;
    this.deps.feed?.publish({
      type: 'call',
      conversationId,
      callSid,
      leg,
      state,
      at: this.deps.clock.now().toISOString(),
    });
  }

  private atCapacity(callSid: string): boolean {
    const full = this.active.size >= this.deps.maxConcurrentCalls;
    if (full) this.deps.logger.warn({ callSid, active: this.active.size }, 'call rejected: at capacity');
    return full;
  }

  private async profile(purpose: SessionPurpose, callSid: string): Promise<Profile | null> {
    if (purpose.kind === 'intake') {
      const language = purpose.language;
      const verified = purpose.verified === true;
      const memory = verified ? await this.recall(purpose.callerPhone) : null;
      const pending = await this.pending(purpose.callerPhone, verified, language);
      return {
        conversationId: callSid,
        leg: 'intake',
        callerPhone: purpose.callerPhone,
        language,
        greeting: greetingFor(language, memory, pending),
        greetingBy: 'relay',
        tools: intakeTools(this.deps, {
          verified,
          managesPending: canManagePending(purpose.callerPhone, verified),
        }),
        systemPrompt: (context) => intakePrompt({ ...context, memory, pending }),
      };
    }
    if (purpose.kind === 'receptionist') return this.receptionistProfile();

    const mission = await this.deps.missions.findById(purpose.missionId);
    if (mission === null || !legIsActive(mission, purpose.kind)) return null;
    const { missions, clock, broker } = this.deps;
    const shared = {
      conversationId: mission.callSid,
      leg: purpose.kind,
      callerPhone: mission.requesterPhone,
    };
    switch (purpose.kind) {
      case 'mission':
        return {
          ...shared,
          language: mission.targetLanguage,
          greeting: outboundOpening(mission.targetLanguage, mission.requesterName),
          greetingBy: 'session',
          tools: missionTools({
            missionId: mission.id,
            missions,
            clock,
            callerLanguageName: languageName(mission.requesterLanguage),
            ...(broker === undefined ? {} : { consultant: broker }),
          }),
          systemPrompt: ({ now }) => missionPrompt(mission, now),
          holding: async () => {
            const latest = await missions.findById(mission.id);
            return latest !== null && openConsult(latest) !== null;
          },
        };
      case 'consult': {
        const question = openConsult(mission)?.question ?? '';
        return {
          ...shared,
          language: mission.requesterLanguage,
          greeting: consultOpening(mission.requesterLanguage, mission.requesterName, mission.targetName),
          greetingBy: 'relay',
          tools:
            broker === undefined ? [endCallTool()] : [relayAnswerTool(mission.id, broker), endCallTool()],
          systemPrompt: ({ now }) => consultPrompt(mission, question, now),
        };
      }
      case 'callback':
        return {
          ...shared,
          language: mission.requesterLanguage,
          greeting: callbackOpening(mission.requesterLanguage, mission),
          greetingBy: 'relay',
          tools: [endCallTool()],
          systemPrompt: ({ now }) => callbackPrompt(mission, now),
        };
    }
  }

  private receptionistProfile(): Profile {
    return {
      conversationId: 'receptionist',
      leg: null,
      callerPhone: '+10000000000',
      language: 'en-US',
      greeting: DEMO_CLINIC.greeting,
      greetingBy: 'relay',
      tools: [endCallTool()],
      systemPrompt: ({ now }) => receptionistPrompt(now),
      digitMode: 'single',
    };
  }
}

/** The intake greeting: by name for a remembered caller (ADR 0019), the standard one otherwise. */
function greetingFor(
  language: LanguageCode,
  memory: CallerProfile | null,
  pending: readonly PendingCall[] = [],
): string {
  const name = memory?.name ?? null;
  const next = pending[0];
  if (next !== undefined)
    return pendingGreeting(language, {
      name,
      remembers: memory !== null,
      targetName: next.targetName,
      when: next.when,
    });
  return name === null ? phrasesFor(language).greeting : welcomeBack(language, name);
}

/** Whether an outbound leg still makes sense for the mission's current state. */
function legIsActive(mission: Mission, leg: OutboundLeg): boolean {
  switch (leg) {
    case 'mission':
      return mission.status === 'calling';
    case 'consult':
      return mission.status === 'calling' && openConsult(mission) !== null;
    case 'callback':
      return mission.status === 'completed' || mission.status === 'failed';
  }
}
