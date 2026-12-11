import { z } from 'zod';

import { MissionError, recordOutcome } from '../../domain/mission.js';
import { type Clock, type MissionRepository } from '../ports.js';
import { endCallTool, setLanguageTool } from './common-tools.js';
import { type Tool, type ToolOutcome } from './tool.js';

const OUTCOME_STATUSES = ['achieved', 'partial', 'not_achieved', 'needs_caller'] as const;

const outcomeSchema = z.object({
  status: z.enum(OUTCOME_STATUSES),
  summary: z.string().min(1),
  details: z.array(z.string()).default([]),
});

/** Tools of the outbound mission call: report how it went, switch language, hang up. */
export function missionTools(deps: {
  readonly missionId: string;
  readonly missions: MissionRepository;
  readonly clock: Clock;
}): readonly Tool[] {
  const report: Tool = {
    spec: {
      name: 'report_outcome',
      description:
        'Record how the call went, before saying goodbye. The caller receives this report. Call it again to correct it.',
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: [...OUTCOME_STATUSES],
            description:
              'achieved: goal done. partial: part of it. not_achieved: impossible. needs_caller: they need the caller or a decision you may not make.',
          },
          summary: { type: 'string', description: 'One or two sentences in English for the caller.' },
          details: {
            type: 'array',
            items: { type: 'string' },
            description: 'Concrete facts: date, time, price, names, confirmation number.',
          },
        },
        required: ['status', 'summary'],
      },
    },
    async run(args): Promise<ToolOutcome> {
      const parsed = outcomeSchema.safeParse(args);
      if (!parsed.success)
        return { content: `Error: ${parsed.error.issues.map((issue) => issue.message).join('; ')}` };
      const mission = await deps.missions.findById(deps.missionId);
      if (mission === null) return { content: 'Error: the mission no longer exists.' };
      try {
        await deps.missions.save(recordOutcome(mission, parsed.data, deps.clock.now()));
      } catch (error) {
        if (error instanceof MissionError) return { content: `Error: ${error.problems.join('; ')}` };
        throw error;
      }
      return { content: 'Outcome recorded. Now thank them, say goodbye and call end_call.' };
    },
  };

  return [report, setLanguageTool(), endCallTool()];
}
