import { rememberMission } from '../domain/caller-memory.js';
import { isTextClient, maskPhone } from '../domain/phone.js';
import {
  attachOutboundCall,
  failMission,
  markNotified,
  type Mission,
  MissionError,
  needsNotification,
  scheduleRetry,
  startCalling,
} from '../domain/mission.js';
import {
  decideDial,
  decideFollowUp,
  keepsHours,
  type OutboundRules,
  startOfDay,
} from '../domain/outbound-policy.js';
import { retrySms, smsSummary, whenWords } from '../domain/phrases.js';
import { planFirstCall, planRetry, type RetryRules } from '../domain/retry-policy.js';
import { type LiveFeed } from './live.js';
import {
  type CallerMemory,
  type Clock,
  type Logger,
  type Messenger,
  type MissionRepository,
  type OutboundCaller,
  type OutboundLeg,
} from './ports.js';

export interface DispatchSettings {
  readonly rules: OutboundRules;
  /** Calls that span days (ADR 0021). */
  readonly retry: RetryRules;
  /**
   * Real SMS (ADR 0026): only callers whose number starts with this prefix can reply to Hablo's texts
   * (same country as Hablo's number); others are told to call. Absent: everyone can reply (simulated).
   */
  readonly textRepliesFrom?: string;
  /** Retry rules of calls by typing, on the simulated network (ADR 0025). Absent: `retry`. */
  readonly textRetry?: RetryRules;
  /** Caller ID of outbound calls and SMS: Hablo's Twilio number. */
  readonly from: string;
  readonly answerUrl: (missionId: string, leg: OutboundLeg) => string;
  readonly statusCallbackUrl: (missionId: string, leg: OutboundLeg) => string;
  readonly ringTimeoutSeconds: number;
  readonly timeLimitSeconds: number;
  readonly machineDetection: boolean;
}

/** Final call statuses Twilio reports in the status callback, and what they mean for a mission. */
const FAILURES: Readonly<Record<string, string>> = {
  busy: 'busy',
  'no-answer': 'no-answer',
  failed: 'call-failed',
  canceled: 'canceled',
  completed: 'ended-without-outcome',
};

/**
 * Places every outbound call of a mission (ADR 0009): the mission call when the intake hangs up, the
 * consult and callback legs to the caller (ADR 0011, 0012), and tells the caller the result by SMS and
 * callback once the mission is over. Every dial passes the outbound policy first.
 */
export class MissionDispatcher {
  private sweeping = false;

  constructor(
    private readonly deps: {
      readonly missions: MissionRepository;
      readonly caller: OutboundCaller;
      readonly messenger?: Messenger;
      /** Returning callers (ADR 0019). */
      readonly memory?: CallerMemory;
      readonly feed?: LiveFeed;
      readonly clock: Clock;
      readonly logger: Logger;
      readonly settings: DispatchSettings;
    },
  ) {}

  /** The intake call `intakeCallSid` ended: dial its mission if the caller confirmed one. */
  async afterIntake(intakeCallSid: string): Promise<Mission | null> {
    const mission = await this.deps.missions.findByCallSid(intakeCallSid);
    if (mission?.status !== 'confirmed') return null;
    return this.dispatch(mission);
  }

  async dispatch(mission: Mission): Promise<Mission> {
    const { missions, clock, logger, settings } = this.deps;
    const now = clock.now();
    const today = startOfDay(now);
    const decision = decideDial(mission, settings.rules, {
      caller: await missions.dialsSince(mission.requesterPhone, today),
      all: await missions.dialsSince(null, today),
    });
    if (!decision.ok) {
      logger.warn({ missionId: mission.id, reason: decision.reason }, 'mission not dialed');
      const failed = failMission(mission, `blocked: ${decision.reason}`, now);
      await missions.save(failed);
      await this.notify(mission.id);
      return (await missions.findById(mission.id)) ?? failed;
    }

    // A time the caller chose wins (ADR 0022); otherwise a real place that is closed now gets its first
    // (or next) try when it opens (ADR 0021).
    const chosen = mission.chosenAt === undefined ? null : new Date(mission.chosenAt);
    if (chosen !== null && chosen.getTime() > now.getTime())
      return this.schedule(mission, 'requested', chosen);
    const opening =
      chosen === null ? planFirstCall(mission, now, this.retryFor(mission), decision.keepsHours) : null;
    if (opening === 'too-late') {
      logger.info({ missionId: mission.id }, 'mission not dialed: closed beyond the horizon');
      await missions.save(failMission(mission, 'closed', now));
      await this.notify(mission.id);
      return (await missions.findById(mission.id)) ?? mission;
    }
    if (opening !== null) return this.schedule(mission, 'closed', opening);

    const calling = startCalling(mission, now);
    await missions.save(calling);
    try {
      const { callSid } = await this.place(calling, 'mission', decision.to);
      // The callee may answer before we get here: never overwrite what the call already recorded.
      const latest = (await missions.findById(mission.id)) ?? calling;
      if (latest.status !== 'calling') return latest;
      const dialed = attachOutboundCall(latest, callSid);
      await missions.save(dialed);
      logger.info(
        { missionId: mission.id, callSid, to: maskPhone(decision.to), mode: settings.rules.mode },
        'mission dialed',
      );
      return dialed;
    } catch (error) {
      logger.error({ missionId: mission.id, err: describe(error) }, 'outbound call could not be placed');
      const failed = failMission(calling, 'call-not-placed', clock.now());
      await missions.save(failed);
      await this.notify(mission.id);
      return (await missions.findById(mission.id)) ?? failed;
    }
  }

  /**
   * When the first try of a just-confirmed mission will be made: `null` right away, at the time the
   * caller chose (ADR 0022), or when the place opens (ADR 0021).
   */
  firstTryAt(mission: Mission): { readonly at: Date; readonly reason: 'requested' | 'closed' } | null {
    const { settings, clock } = this.deps;
    const now = clock.now();
    if (mission.chosenAt !== undefined && Date.parse(mission.chosenAt) > now.getTime())
      return { at: new Date(mission.chosenAt), reason: 'requested' };
    const opening = planFirstCall(mission, now, this.retryFor(mission), keepsHours(mission, settings.rules));
    return opening instanceof Date ? { at: opening, reason: 'closed' } : null;
  }

  /**
   * A try of the mission call reached nobody (`no-answer`, `busy`, `voicemail`, Hablo at capacity…):
   * schedule another one if the retry rules allow it, otherwise the mission fails (ADR 0021). The caller
   * is told the result when the call is over (`notify`), or gets an SMS saying when Hablo tries again.
   */
  async tryFailed(missionId: string, reason: string): Promise<Mission | null> {
    const { missions, clock, logger, settings } = this.deps;
    const mission = await missions.findById(missionId);
    if (mission?.status !== 'calling') return mission;
    const now = clock.now();
    const plan = planRetry(mission, reason, now, this.retryFor(mission), keepsHours(mission, settings.rules));
    if (plan.retry) return this.schedule(mission, reason, plan.at);
    const failed = failMission(mission, reason, now);
    await missions.save(failed);
    logger.info({ missionId, reason, attempts: mission.attempts }, 'mission call ended without outcome');
    return failed;
  }

  /**
   * Dials every scheduled mission whose time has come. Called on a timer (`main/server.ts`); a sweep that
   * is still running is not started again.
   */
  async dialDue(): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    try {
      const due = await this.deps.missions.dueBefore(this.deps.clock.now());
      for (const mission of due) {
        try {
          await this.dispatch(mission);
        } catch (error) {
          this.deps.logger.error({ missionId: mission.id, err: describe(error) }, 'scheduled try failed');
        }
      }
      return due.length;
    } finally {
      this.sweeping = false;
    }
  }

  private async schedule(mission: Mission, reason: string, at: Date): Promise<Mission> {
    const scheduled = scheduleRetry(mission, reason, at);
    await this.deps.missions.save(scheduled);
    this.deps.logger.info(
      { missionId: mission.id, reason, attempts: mission.attempts, at: at.toISOString() },
      'mission try scheduled',
    );
    await this.announceRetry(scheduled, at);
    return scheduled;
  }

  /** "I couldn't reach them yet; I'll try again Monday 9:00 AM": by SMS, and on the live view. */
  private async announceRetry(mission: Mission, at: Date): Promise<void> {
    const { messenger, settings, clock, logger } = this.deps;
    // A time the caller just chose needs no text: they know.
    if (mission.failure === 'requested') return;
    if (messenger === undefined || mission.requesterPhone.startsWith('client:')) return;
    if (!decideFollowUp(mission, settings.rules).ok) return;
    const when = whenWords(mission.requesterLanguage, at, mission.requesterPhone, mission.targetPhone);
    // With real SMS a reply reaches Hablo only from its own country; elsewhere texts may come from a
    // carrier short code, so the caller is told to call instead (ADR 0026).
    const prefix = settings.textRepliesFrom;
    const callHablo =
      prefix === undefined || mission.requesterPhone.startsWith(prefix) ? undefined : settings.from;
    const body = retrySms(mission.requesterLanguage, mission, when, callHablo);
    try {
      await messenger.sendSms({ to: mission.requesterPhone, from: settings.from, body });
      this.deps.feed?.publish({
        type: 'sms',
        conversationId: mission.callSid,
        body,
        at: clock.now().toISOString(),
      });
    } catch (error) {
      logger.error({ missionId: mission.id, err: describe(error) }, 'retry SMS not sent');
    }
  }

  /**
   * Calls the caller back, for a consult or with the result. Returns the call's SID, or null if it cannot
   * be placed.
   */
  async placeFollowUp(mission: Mission, leg: Exclude<OutboundLeg, 'mission'>): Promise<string | null> {
    const decision = decideFollowUp(mission, this.deps.settings.rules);
    if (!decision.ok) {
      this.deps.logger.warn({ missionId: mission.id, leg, reason: decision.reason }, 'follow-up not dialed');
      return null;
    }
    try {
      const { callSid } = await this.place(mission, leg, decision.to);
      this.deps.logger.info({ missionId: mission.id, leg, callSid }, 'follow-up dialed');
      return callSid;
    } catch (error) {
      this.deps.logger.error({ missionId: mission.id, leg, err: describe(error) }, 'follow-up not placed');
      return null;
    }
  }

  /**
   * Tells the caller how the mission ended, once: an SMS summary in their language and a callback.
   * Safe to call from every place a mission can end; only the first call does anything.
   */
  async notify(missionId: string): Promise<void> {
    const { missions, clock, logger, messenger, settings } = this.deps;
    const mission = await missions.findById(missionId);
    if (mission === null || !needsNotification(mission)) return;
    const notified = markNotified(mission, clock.now());
    await missions.save(notified);
    await this.learn(notified);

    // Only phones get texts: a browser client hears the callback instead.
    const textable = !mission.requesterPhone.startsWith('client:');
    if (messenger !== undefined && textable && decideFollowUp(mission, settings.rules).ok) {
      try {
        const body = smsSummary(mission.requesterLanguage, mission, settings.from);
        await messenger.sendSms({ to: mission.requesterPhone, from: settings.from, body });
        this.deps.feed?.publish({
          type: 'sms',
          conversationId: mission.callSid,
          body,
          at: clock.now().toISOString(),
        });
      } catch (error) {
        logger.error({ missionId, err: describe(error) }, 'result SMS not sent');
      }
    }
    await this.placeFollowUp(notified, 'callback');
  }

  /** A verified caller's finished mission goes to their memory (ADR 0019). Never fails the notice. */
  private async learn(mission: Mission): Promise<void> {
    const memory = this.deps.memory;
    if (memory === undefined || mission.rememberCaller !== true) return;
    try {
      const previous = await memory.recall(mission.requesterPhone);
      await memory.remember(
        mission.requesterPhone,
        rememberMission(previous, mission, this.deps.clock.now()),
      );
    } catch (error) {
      this.deps.logger.warn({ missionId: mission.id, err: describe(error) }, 'mission not remembered');
    }
  }

  /**
   * Twilio's status callback for any leg. A mission call that ends without an outcome is tried again
   * later or fails (ADR 0021); when the mission is over, the caller is told the result. A late status of
   * an earlier try (`callSid` not the current call) changes nothing.
   */
  async onCallStatus(
    missionId: string,
    leg: OutboundLeg,
    callStatus: string,
    callSid?: string,
  ): Promise<void> {
    const failure = FAILURES[callStatus];
    if (failure === undefined || leg !== 'mission') return;
    const mission = await this.deps.missions.findById(missionId);
    if (mission === null) return;
    const stale =
      callSid !== undefined && mission.outboundCallSid !== null && callSid !== mission.outboundCallSid;
    if (stale) return;
    if (mission.status === 'calling') {
      try {
        await this.tryFailed(missionId, failure);
      } catch (error) {
        if (!(error instanceof MissionError)) throw error;
      }
    }
    await this.notify(missionId);
  }

  private retryFor(mission: Mission): RetryRules {
    const { settings } = this.deps;
    return isTextClient(mission.requesterPhone) ? (settings.textRetry ?? settings.retry) : settings.retry;
  }

  private place(mission: Mission, leg: OutboundLeg, to: string): Promise<{ readonly callSid: string }> {
    const { settings } = this.deps;
    return this.deps.caller.placeCall({
      ...(isTextClient(mission.requesterPhone) ? { simulated: true as const } : {}),
      leg,
      to,
      from: settings.from,
      answerUrl: settings.answerUrl(mission.id, leg),
      statusCallbackUrl: settings.statusCallbackUrl(mission.id, leg),
      // A person called back rings longer than a business line: on an international call the phone only
      // starts ringing several seconds after the dial (ADR 0026).
      timeoutSeconds:
        leg === 'mission'
          ? settings.ringTimeoutSeconds
          : Math.max(settings.ringTimeoutSeconds, FOLLOW_UP_RING_SECONDS),
      timeLimitSeconds: settings.timeLimitSeconds,
      // Answering-machine detection where it helps (ADR 0026):
      // - the target, to retry a voicemail; never the demo receptionist (Hablo's own number, whose menu
      //   sounds like a voicemail greeting);
      // - the result callback, waiting for the beep: on voicemail the result is left as a message, and a
      //   person taken for a machine still hears it;
      // - never the consult, which needs a person to answer a question now.
      ...detection(settings.machineDetection, leg, to, settings.rules.demoNumber),
    });
  }
}

function detection(
  enabled: boolean,
  leg: OutboundLeg,
  to: string,
  demoNumber: string | null,
): { readonly machineDetection: boolean; readonly leaveMessage?: true } {
  if (!enabled || to.startsWith('client:')) return { machineDetection: false };
  if (leg === 'mission') return { machineDetection: to !== demoNumber };
  if (leg === 'callback') return { machineDetection: true, leaveMessage: true };
  return { machineDetection: false };
}

/** Least ring time for calls to the caller (consult, callback). */
const FOLLOW_UP_RING_SECONDS = 50;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
