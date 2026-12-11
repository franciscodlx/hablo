import { z } from 'zod';

import { isSupportedLanguage, languageName, SUPPORTED_LANGUAGES } from '../../domain/language.js';
import {
  cancelMission,
  confirmMission,
  draftMission,
  type Mission,
  MissionError,
  reviseMission,
} from '../../domain/mission.js';
import { normalizePhone } from '../../domain/phone.js';
import { type Clock, type IdGenerator, type MissionRepository } from '../ports.js';
import { type Tool, type ToolContext, type ToolOutcome } from './tool.js';

const languageSchema = z.string().refine(isSupportedLanguage, {
  error: `language must be one of ${SUPPORTED_LANGUAGES.join(', ')}`,
});

const draftSchema = z.object({
  targetName: z.string(),
  targetPhone: z.string(),
  targetLanguage: languageSchema,
  goal: z.string(),
  facts: z.array(z.string()).default([]),
  limits: z.array(z.string()).default([]),
});

const endCallSchema = z.object({ reason: z.string().default('completed') });
const setLanguageSchema = z.object({ language: languageSchema });

export interface IntakeDependencies {
  readonly missions: MissionRepository;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

/**
 * The intake tools: turning what the caller asks into a confirmed mission. One instance per call, so it
 * can remember at which caller turn the draft was read back (confirmation needs a later turn).
 */
export function intakeTools(deps: IntakeDependencies): readonly Tool[] {
  let draftedAtTurn: number | null = null;

  const current = async (context: ToolContext): Promise<Mission | null> =>
    deps.missions.findByCallSid(context.callSid);

  const draft: Tool = {
    spec: {
      name: 'draft_mission',
      description:
        'Save or replace the draft of the call Hablo will make for the caller. Call it as soon as you know who to call, their number, the language spoken there and the goal. Afterwards, read the draft back to the caller and ask for an explicit yes.',
      inputSchema: {
        type: 'object',
        properties: {
          targetName: { type: 'string', description: 'Who to call, as the caller named them.' },
          targetPhone: {
            type: 'string',
            description: 'Full international number with country code, e.g. +15551234567.',
          },
          targetLanguage: {
            type: 'string',
            enum: [...SUPPORTED_LANGUAGES],
            description: 'Language spoken by the person who will answer.',
          },
          goal: { type: 'string', description: 'What the call must achieve, in one sentence, in English.' },
          facts: {
            type: 'array',
            items: { type: 'string' },
            description: 'Facts Hablo may share on the call (name, availability…), in English.',
          },
          limits: {
            type: 'array',
            items: { type: 'string' },
            description: 'What Hablo must not agree to or disclose without the caller, in English.',
          },
        },
        required: ['targetName', 'targetPhone', 'targetLanguage', 'goal'],
      },
    },
    async run(args, context): Promise<ToolOutcome> {
      const parsed = draftSchema.safeParse(args);
      if (!parsed.success)
        return { content: `Error: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
      const phone = normalizePhone(parsed.data.targetPhone);
      const input = {
        ...parsed.data,
        targetPhone: phone ?? parsed.data.targetPhone,
      };
      try {
        const existing = await current(context);
        const mission =
          existing?.status === 'draft'
            ? reviseMission(existing, input)
            : draftMission({
                id: deps.ids.next('ms'),
                callSid: context.callSid,
                requesterPhone: context.callerPhone,
                requesterLanguage: context.language,
                draft: input,
                now: deps.clock.now(),
              });
        await deps.missions.save(mission);
        draftedAtTurn = context.callerTurns;
        return {
          content: [
            'Draft saved. Now read it back briefly in the caller’s language, then ask: "Shall I make the call?"',
            `Call: ${mission.targetName} at ${mission.targetPhone}, speaking ${languageName(mission.targetLanguage)}.`,
            `Goal: ${mission.goal}`,
            mission.facts.length > 0 ? `May share: ${mission.facts.join('; ')}` : 'May share: nothing extra.',
            mission.limits.length > 0 ? `Must not: ${mission.limits.join('; ')}` : '',
          ]
            .filter((line) => line !== '')
            .join('\n'),
        };
      } catch (error) {
        if (error instanceof MissionError) return { content: `Error: ${error.problems.join('; ')}` };
        throw error;
      }
    },
  };

  const confirm: Tool = {
    spec: {
      name: 'confirm_mission',
      description:
        'Confirm the drafted call. ONLY after the caller explicitly said yes to the read-back draft. Never on your own initiative.',
      inputSchema: { type: 'object', properties: {} },
    },
    async run(_args, context): Promise<ToolOutcome> {
      const mission = await current(context);
      if (mission === null) return { content: 'Error: there is no draft yet. Use draft_mission first.' };
      if (mission.status === 'confirmed') return { content: 'Already confirmed.' };
      if (draftedAtTurn === null || context.callerTurns <= draftedAtTurn) {
        return {
          content:
            'Error: the caller has not answered the read-back yet. Read the draft back and wait for their explicit yes.',
        };
      }
      const confirmed = confirmMission(mission, deps.clock.now());
      await deps.missions.save(confirmed);
      return {
        content: `Confirmed (mission ${confirmed.id}). Tell the caller, in their language, that you will call ${confirmed.targetName} now and call them back at this number with the result, and ask if there is anything else.`,
      };
    },
  };

  const cancel: Tool = {
    spec: {
      name: 'cancel_mission',
      description: 'Cancel the drafted or confirmed call because the caller no longer wants it.',
      inputSchema: { type: 'object', properties: {} },
    },
    async run(_args, context): Promise<ToolOutcome> {
      const mission = await current(context);
      if (mission === null) return { content: 'There was nothing to cancel.' };
      await deps.missions.save(cancelMission(mission));
      draftedAtTurn = null;
      return { content: 'Cancelled. Tell the caller it is cancelled.' };
    },
  };

  const setLanguage: Tool = {
    spec: {
      name: 'set_language',
      description:
        'Switch the language you speak and listen in, when the caller speaks or asks for another language.',
      inputSchema: {
        type: 'object',
        properties: { language: { type: 'string', enum: [...SUPPORTED_LANGUAGES] } },
        required: ['language'],
      },
    },
    run(args): Promise<ToolOutcome> {
      const parsed = setLanguageSchema.safeParse(args);
      if (!parsed.success)
        return Promise.resolve({ content: `Error: ${parsed.error.issues[0]?.message ?? 'invalid'}` });
      const language = parsed.data.language;
      return Promise.resolve({
        content: `Now speaking ${languageName(language)}. Continue in ${languageName(language)}.`,
        effects: { switchLanguage: language },
      });
    },
  };

  const endCall: Tool = {
    spec: {
      name: 'end_call',
      description:
        'Hang up after your current reply. Use it once you said goodbye, or if the caller asks to hang up.',
      inputSchema: {
        type: 'object',
        properties: { reason: { type: 'string', description: 'Why the call ends, e.g. completed.' } },
      },
    },
    run(args): Promise<ToolOutcome> {
      const parsed = endCallSchema.safeParse(args);
      const reason = parsed.success ? parsed.data.reason : 'completed';
      return Promise.resolve({
        content: 'The call will end after your reply. Say a short goodbye.',
        effects: { endCall: reason },
      });
    },
  };

  return [draft, confirm, cancel, setLanguage, endCall];
}
