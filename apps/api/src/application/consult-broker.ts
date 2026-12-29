import { z } from 'zod';

import {
  askCaller,
  attachConsultCall,
  consultCallMatches,
  MissionError,
  openConsult,
  settleConsult,
} from '../domain/mission.js';
import { type CallSession } from './call-session.js';
import { type MissionDispatcher } from './mission-dispatcher.js';
import { type Clock, type Logger, type MissionRepository } from './ports.js';
import { type Tool, type ToolOutcome } from './tools/tool.js';
import { type CallerConsultant } from './tools/mission-tools.js';

/** Least time between a settled consult and dialing the next one, so the caller's phone is free. */
const CONSULT_GAP_MS = 12_000;
/** Least time between the previous consult call hanging up and dialing the next one. */
const LINE_CLEAR_MS = 6_000;
/** While the previous consult call is still up, check this often whether it hung up… */
const LINE_POLL_MS = 500;
/** …for at most this many checks (20 s): a goodbye takes a few seconds. */
const LINE_POLLS = 40;

/**
 * Live consult (ADR 0011): while the target holds, Hablo calls the caller on a second line, asks the
 * question in the caller's language, and the answer flows back into the mission call as a note.
 * Two AI call legs, one orchestrator. Replaces a conference bridge, which would put two people who do
 * not share a language on the same line.
 */
export class ConsultBroker implements CallerConsultant {
  private readonly missionCalls = new Map<string, CallSession>();
  /** When each mission's last consult was settled (monotonic ms): the next one waits for the line to clear. */
  private readonly settledAt = new Map<string, number>();
  /** Missions whose consult call is up right now: the caller's phone is busy. */
  private readonly linesUp = new Set<string>();
  /** When each mission's last consult call hung up (monotonic ms). */
  private readonly hungUpAt = new Map<string, number>();

  constructor(
    private readonly deps: {
      readonly missions: MissionRepository;
      readonly dispatcher: MissionDispatcher;
      readonly clock: Clock;
      readonly logger: Logger;
      /** Waits before dialing a second consult; injected to keep tests instant. */
      readonly wait?: (ms: number) => Promise<void>;
    },
  ) {}

  /** The mission call of `missionId` is live: notes are delivered to it. */
  attach(missionId: string, session: CallSession): void {
    this.missionCalls.set(missionId, session);
  }

  detach(missionId: string): void {
    this.missionCalls.delete(missionId);
  }

  /** A consult call of `missionId` connected: the caller's phone is busy until `lineDown`. */
  lineUp(missionId: string): void {
    this.linesUp.add(missionId);
  }

  lineDown(missionId: string): void {
    this.linesUp.delete(missionId);
    this.hungUpAt.set(missionId, this.deps.clock.monotonicMs());
  }

  async ask(missionId: string, question: string): Promise<string> {
    const { missions, dispatcher, clock } = this.deps;
    const mission = await missions.findById(missionId);
    if (mission === null) return 'Error: the mission no longer exists.';
    const name = mission.requesterName ?? 'the caller';
    let asking;
    try {
      asking = askCaller(mission, question, clock.now());
    } catch (error) {
      if (error instanceof MissionError) return `Error: ${error.problems.join('; ')}`;
      throw error;
    }
    await missions.save(asking);
    // A second call while the first is still saying goodbye, or seconds after it hung up, hits
    // voicemail or a busy line (ADR 0026): wait for the first to end, then give the phone time to clear.
    const wait = this.deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let polls = 0; this.linesUp.has(missionId) && polls < LINE_POLLS; polls += 1)
      await wait(LINE_POLL_MS);
    const now = clock.monotonicMs();
    const settled = this.settledAt.get(missionId);
    const hungUp = this.hungUpAt.get(missionId);
    const left = Math.max(
      settled === undefined ? 0 : CONSULT_GAP_MS - (now - settled),
      hungUp === undefined ? 0 : LINE_CLEAR_MS - (now - hungUp),
    );
    if (left > 0) await wait(left);
    const callSid = await dispatcher.placeFollowUp(asking, 'consult');
    if (callSid === null) {
      await missions.save(settleConsult(asking, null));
      return `${name} cannot be reached right now. Decide without it if you may, or report needs_caller.`;
    }
    // The consult call may already have been answered: attach the call to the latest state.
    const latest = await missions.findById(missionId);
    if (latest !== null && openConsult(latest) !== null)
      await missions.save(attachConsultCall(latest, callSid));
    return `Calling ${name} now with your question. Ask them to hold for a moment, then call wait_silently. ${name}'s answer will arrive as a bracketed note.`;
  }

  /** The caller answered on the consult line `callSid`. */
  async answer(missionId: string, answer: string, callSid?: string): Promise<boolean> {
    const mission = await this.deps.missions.findById(missionId);
    const open = mission === null ? null : openConsult(mission);
    if (mission === null || open === null || !consultCallMatches(open, callSid)) return false;
    await this.deps.missions.save(settleConsult(mission, answer));
    this.settledAt.set(missionId, this.deps.clock.monotonicMs());
    const name = mission.requesterName ?? 'The caller';
    await this.deliver(
      missionId,
      `${name} answered your question "${open.question}": ${answer}. Tell them now and carry on with the goal.`,
    );
    return true;
  }

  /**
   * The consult line `callSid` ended without an answer (no answer, voicemail, hung up). An earlier
   * consult call ending after a newer question was asked leaves that question alone.
   */
  async unreachable(missionId: string, callSid?: string): Promise<void> {
    const mission = await this.deps.missions.findById(missionId);
    const open = mission === null ? null : openConsult(mission);
    if (mission === null || open === null || !consultCallMatches(open, callSid)) return;
    await this.deps.missions.save(settleConsult(mission, null));
    this.settledAt.set(missionId, this.deps.clock.monotonicMs());
    const name = mission.requesterName ?? 'The caller';
    await this.deliver(
      missionId,
      `${name} could not be reached. Continue without the answer if you may, or report needs_caller.`,
    );
  }

  private async deliver(missionId: string, note: string): Promise<void> {
    const session = this.missionCalls.get(missionId);
    if (session === undefined) {
      this.deps.logger.info({ missionId }, 'consult settled after the mission call ended');
      return;
    }
    await session.onNote(note);
  }
}

const answerSchema = z.object({ answer: z.string().min(1).max(300) });

/** The consult leg's tool: hand the caller's answer to the mission call. */
export function relayAnswerTool(missionId: string, broker: ConsultBroker): Tool {
  return {
    spec: {
      name: 'relay_answer',
      description: 'Pass the caller’s answer to the call on hold. Use it as soon as they answer.',
      inputSchema: {
        type: 'object',
        properties: { answer: { type: 'string', description: 'The answer, in English.' } },
        required: ['answer'],
      },
    },
    async run(args, context): Promise<ToolOutcome> {
      const parsed = answerSchema.safeParse(args);
      if (!parsed.success) return { content: `Error: ${parsed.error.issues[0]?.message ?? 'invalid'}` };
      const delivered = await broker.answer(missionId, parsed.data.answer, context.callSid);
      return {
        content: delivered
          ? 'Passed on. Thank them, say goodbye and call end_call.'
          : 'The question was already settled. Thank them, say goodbye and call end_call.',
      };
    },
  };
}
