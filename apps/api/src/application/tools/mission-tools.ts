import { z } from 'zod';

import { MissionError, recordOutcome } from '../../domain/mission.js';
import { type Clock, type MissionRepository } from '../ports.js';
import { endCallTool, setLanguageTool } from './common-tools.js';
import { type Tool, type ToolOutcome } from './tool.js';

const OUTCOME_STATUSES = ['achieved', 'partial', 'not_achieved', 'needs_caller'] as const;

const outcomeSchema = z.object({
  status: z.enum(OUTCOME_STATUSES),
  summary: z.string().min(1),
  callerSummary: z.string().default(''),
  details: z.array(z.string()).default([]),
});

const keysSchema = z.object({
  digits: z.string().regex(/^[0-9*#w]{1,20}$/u, 'digits: 0-9, *, #, w (pause)'),
});
const questionSchema = z.object({ question: z.string().min(3).max(300) });

/** Asks the caller a question on another line while the target holds (ADR 0011). */
export interface CallerConsultant {
  ask(missionId: string, question: string): Promise<string>;
}

/**
 * Tools of the outbound mission call: phone menus and hold (ADR 0013), asking the caller (ADR 0011),
 * reporting the outcome, switching language, hanging up.
 */
export function missionTools(deps: {
  readonly missionId: string;
  readonly missions: MissionRepository;
  readonly clock: Clock;
  readonly consultant?: CallerConsultant;
  readonly callerLanguageName?: string;
}): readonly Tool[] {
  const pressKeys: Tool = {
    spec: {
      name: 'press_keys',
      description:
        'Press phone keys to navigate an automated menu ("for appointments, press 1"). Do not speak to menus.',
      inputSchema: {
        type: 'object',
        properties: {
          digits: { type: 'string', description: 'Keys to press: 0-9, *, #. "w" waits half a second.' },
        },
        required: ['digits'],
      },
    },
    run(args): Promise<ToolOutcome> {
      const parsed = keysSchema.safeParse(args);
      if (!parsed.success)
        return Promise.resolve({ content: `Error: ${parsed.error.issues[0]?.message ?? 'invalid'}` });
      return Promise.resolve({
        content: `Pressed ${parsed.data.digits}. Wait for what the menu or the person says next.`,
        effects: { sendDigits: parsed.data.digits, quiet: true },
      });
    },
  };

  const waitSilently: Tool = {
    spec: {
      name: 'wait_silently',
      description:
        'Say nothing this turn: you are on hold, hearing music or a recorded message, or waiting for the caller to answer your question.',
      inputSchema: { type: 'object', properties: {} },
    },
    run(): Promise<ToolOutcome> {
      return Promise.resolve({ content: 'Waiting silently.', effects: { quiet: true } });
    },
  };

  const askCaller: Tool = {
    spec: {
      name: 'ask_caller',
      description:
        'They need something only the caller knows or may decide (a date of birth, a choice, a yes to a cost). Hablo calls the caller on another line and asks; the answer arrives later as a bracketed note. Ask them to hold first.',
      inputSchema: {
        type: 'object',
        properties: { question: { type: 'string', description: 'One short question, in English.' } },
        required: ['question'],
      },
    },
    async run(args): Promise<ToolOutcome> {
      const parsed = questionSchema.safeParse(args);
      if (!parsed.success) return { content: `Error: ${parsed.error.issues[0]?.message ?? 'invalid'}` };
      if (deps.consultant === undefined)
        return {
          content: 'The caller cannot be reached during this call. Decide without it or report needs_caller.',
        };
      return { content: await deps.consultant.ask(deps.missionId, parsed.data.question) };
    },
  };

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
          summary: { type: 'string', description: 'One or two sentences in English.' },
          callerSummary: {
            type: 'string',
            description: `The same summary in ${deps.callerLanguageName ?? "the caller's language"}: it is read to them and sent by SMS.`,
          },
          details: {
            type: 'array',
            items: { type: 'string' },
            description: 'Concrete facts: date, time, price, names, confirmation number.',
          },
        },
        required: ['status', 'summary', 'callerSummary'],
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

  return [pressKeys, waitSilently, askCaller, report, setLanguageTool(), endCallTool()];
}
