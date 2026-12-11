import { z } from 'zod';

import { askCaller, MissionError, openConsult, settleConsult } from '../domain/mission.js';
import { type CallSession } from './call-session.js';
import { type MissionDispatcher } from './mission-dispatcher.js';
import { type Clock, type Logger, type MissionRepository } from './ports.js';
import { type Tool, type ToolOutcome } from './tools/tool.js';
import { type CallerConsultant } from './tools/mission-tools.js';

/**
 * Live consult (ADR 0011): while the target holds, Hablo calls the caller on a second line, asks the
 * question in the caller's language, and the answer flows back into the mission call as a note.
 * Two AI call legs, one orchestrator. Replaces a conference bridge, which would put two people who do
 * not share a language on the same line.
 */
export class ConsultBroker implements CallerConsultant {
  private readonly missionCalls = new Map<string, CallSession>();

  constructor(
    private readonly deps: {
      readonly missions: MissionRepository;
      readonly dispatcher: MissionDispatcher;
      readonly clock: Clock;
      readonly logger: Logger;
    },
  ) {}

  /** The mission call of `missionId` is live: notes are delivered to it. */
  attach(missionId: string, session: CallSession): void {
    this.missionCalls.set(missionId, session);
  }

  detach(missionId: string): void {
    this.missionCalls.delete(missionId);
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
    const placed = await dispatcher.placeFollowUp(asking, 'consult');
    if (!placed) {
      await missions.save(settleConsult(asking, null));
      return `${name} cannot be reached right now. Decide without it if you may, or report needs_caller.`;
    }
    return `Calling ${name} now with your question. Ask them to hold for a moment, then call wait_silently. ${name}'s answer will arrive as a bracketed note.`;
  }

  /** The caller answered on the consult line. */
  async answer(missionId: string, answer: string): Promise<boolean> {
    const mission = await this.deps.missions.findById(missionId);
    const open = mission === null ? null : openConsult(mission);
    if (mission === null || open === null) return false;
    await this.deps.missions.save(settleConsult(mission, answer));
    const name = mission.requesterName ?? 'The caller';
    await this.deliver(missionId, `${name} answered your question "${open.question}": ${answer}`);
    return true;
  }

  /** The consult line ended without an answer (no answer, voicemail, hung up). */
  async unreachable(missionId: string): Promise<void> {
    const mission = await this.deps.missions.findById(missionId);
    if (mission === null || openConsult(mission) === null) return;
    await this.deps.missions.save(settleConsult(mission, null));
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
    async run(args): Promise<ToolOutcome> {
      const parsed = answerSchema.safeParse(args);
      if (!parsed.success) return { content: `Error: ${parsed.error.issues[0]?.message ?? 'invalid'}` };
      const delivered = await broker.answer(missionId, parsed.data.answer);
      return {
        content: delivered
          ? 'Passed on. Thank them, say goodbye and call end_call.'
          : 'The question was already settled. Thank them, say goodbye and call end_call.',
      };
    },
  };
}
