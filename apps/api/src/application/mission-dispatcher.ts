import { maskPhone } from '../domain/phone.js';
import {
  attachOutboundCall,
  failMission,
  type Mission,
  MissionError,
  startCalling,
} from '../domain/mission.js';
import { decideDial, type OutboundRules, startOfDay } from '../domain/outbound-policy.js';
import { type Clock, type Logger, type MissionRepository, type OutboundCaller } from './ports.js';

export interface DispatchSettings {
  readonly rules: OutboundRules;
  /** Caller ID of outbound calls: Hablo's Twilio number. */
  readonly from: string;
  readonly answerUrl: (missionId: string) => string;
  readonly statusCallbackUrl: (missionId: string) => string;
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
 * Places the outbound call of a confirmed mission (ADR 0009). Runs when the intake call hangs up, so the
 * caller's line is free for the callback. Every dial passes the outbound policy first.
 */
export class MissionDispatcher {
  constructor(
    private readonly deps: {
      readonly missions: MissionRepository;
      readonly caller: OutboundCaller;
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
    const dialsToday = await missions.dialsSince(mission.requesterPhone, startOfDay(now));
    const decision = decideDial(mission, settings.rules, dialsToday);
    if (!decision.ok) {
      logger.warn({ missionId: mission.id, reason: decision.reason }, 'mission not dialed');
      const failed = failMission(mission, `blocked: ${decision.reason}`, now);
      await missions.save(failed);
      return failed;
    }

    const calling = startCalling(mission, now);
    await missions.save(calling);
    try {
      const { callSid } = await this.deps.caller.placeCall({
        to: decision.to,
        from: settings.from,
        answerUrl: settings.answerUrl(mission.id),
        statusCallbackUrl: settings.statusCallbackUrl(mission.id),
        timeoutSeconds: settings.ringTimeoutSeconds,
        timeLimitSeconds: settings.timeLimitSeconds,
        machineDetection: settings.machineDetection,
      });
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
      logger.error(
        { missionId: mission.id, err: error instanceof Error ? error.message : String(error) },
        'outbound call could not be placed',
      );
      const failed = failMission(calling, 'call-not-placed', clock.now());
      await missions.save(failed);
      return failed;
    }
  }

  /** Twilio's status callback: a final status without an outcome means the mission failed. */
  async onCallStatus(missionId: string, callStatus: string): Promise<void> {
    const failure = FAILURES[callStatus];
    if (failure === undefined) return;
    const mission = await this.deps.missions.findById(missionId);
    if (mission?.status !== 'calling') return;
    try {
      await this.deps.missions.save(failMission(mission, failure, this.deps.clock.now()));
      this.deps.logger.info({ missionId, callStatus }, 'mission call ended without outcome');
    } catch (error) {
      if (!(error instanceof MissionError)) throw error;
    }
  }
}
