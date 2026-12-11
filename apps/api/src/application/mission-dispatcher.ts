import { rememberMission } from '../domain/caller-memory.js';
import { maskPhone } from '../domain/phone.js';
import {
  attachOutboundCall,
  failMission,
  markNotified,
  type Mission,
  MissionError,
  needsNotification,
  startCalling,
} from '../domain/mission.js';
import { decideDial, decideFollowUp, type OutboundRules, startOfDay } from '../domain/outbound-policy.js';
import { smsSummary } from '../domain/phrases.js';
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

  /** Calls the caller back, for a consult or with the result. Returns false if it cannot be placed. */
  async placeFollowUp(mission: Mission, leg: Exclude<OutboundLeg, 'mission'>): Promise<boolean> {
    const decision = decideFollowUp(mission, this.deps.settings.rules);
    if (!decision.ok) {
      this.deps.logger.warn({ missionId: mission.id, leg, reason: decision.reason }, 'follow-up not dialed');
      return false;
    }
    try {
      const { callSid } = await this.place(mission, leg, decision.to);
      this.deps.logger.info({ missionId: mission.id, leg, callSid }, 'follow-up dialed');
      return true;
    } catch (error) {
      this.deps.logger.error({ missionId: mission.id, leg, err: describe(error) }, 'follow-up not placed');
      return false;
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
        const body = smsSummary(mission.requesterLanguage, mission);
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
   * Twilio's status callback for any leg. A mission call that ends without an outcome fails; when the
   * mission call is over, the caller is told the result.
   */
  async onCallStatus(missionId: string, leg: OutboundLeg, callStatus: string): Promise<void> {
    const failure = FAILURES[callStatus];
    if (failure === undefined || leg !== 'mission') return;
    const mission = await this.deps.missions.findById(missionId);
    if (mission === null) return;
    if (mission.status === 'calling') {
      try {
        await this.deps.missions.save(failMission(mission, failure, this.deps.clock.now()));
        this.deps.logger.info({ missionId, callStatus }, 'mission call ended without outcome');
      } catch (error) {
        if (!(error instanceof MissionError)) throw error;
      }
    }
    await this.notify(missionId);
  }

  private place(mission: Mission, leg: OutboundLeg, to: string): Promise<{ readonly callSid: string }> {
    const { settings } = this.deps;
    return this.deps.caller.placeCall({
      leg,
      to,
      from: settings.from,
      answerUrl: settings.answerUrl(mission.id, leg),
      statusCallbackUrl: settings.statusCallbackUrl(mission.id, leg),
      timeoutSeconds: settings.ringTimeoutSeconds,
      timeLimitSeconds: settings.timeLimitSeconds,
      machineDetection: settings.machineDetection,
    });
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
