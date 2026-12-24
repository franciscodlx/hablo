import { z } from 'zod';

import { languageName, SUPPORTED_LANGUAGES } from '../../domain/language.js';
import { chooseTime, chosenTimeZone, localClockText } from '../../domain/chosen-time.js';
import {
  cancelMission,
  chooseCallTime,
  confirmMission,
  draftMission,
  type Mission,
  MissionError,
  isPending,
  reviseMission,
} from '../../domain/mission.js';
import { normalizePhone } from '../../domain/phone.js';
import { whenWords } from '../../domain/phrases.js';
import { type CallerMemory, type Clock, type IdGenerator, type MissionRepository } from '../ports.js';
import { endCallTool, languageSchema, setLanguageTool } from './common-tools.js';
import { type Tool, type ToolContext, type ToolOutcome } from './tool.js';

const draftSchema = z.object({
  targetName: z.string(),
  targetPhone: z.string(),
  targetLanguage: languageSchema,
  goal: z.string(),
  facts: z.array(z.string()).default([]),
  limits: z.array(z.string()).default([]),
  requesterName: z.string().optional(),
  callAtLocal: z.string().optional(),
});

export interface IntakeDependencies {
  readonly missions: MissionRepository;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  /** Returning callers (ADR 0019). Absent: Hablo remembers nobody. */
  readonly memory?: CallerMemory;
  /** When the first try will be made: `null` now, or when the place opens (ADR 0021). */
  readonly dispatcher?: {
    firstTryAt(mission: Mission): { readonly at: Date; readonly reason: 'requested' | 'closed' } | null;
  };
}

export interface IntakeOptions {
  /** The caller ID is vouched for: missions may be remembered, and the caller may be forgotten. */
  readonly verified: boolean;
  /** The caller may cancel or move their pending calls (ADR 0022): verified numbers, Hablo's web clients. */
  readonly managesPending?: boolean;
}

/**
 * The intake tools: turning what the caller asks into a confirmed mission. One instance per call, so it
 * can remember at which caller turn the draft was read back (confirmation needs a later turn).
 */
export function intakeTools(
  deps: IntakeDependencies,
  options: IntakeOptions = { verified: false },
): readonly Tool[] {
  let draftedAtTurn: number | null = null;
  // After "forget me", nothing from this call is remembered either.
  let remember = options.verified && deps.memory !== undefined;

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
            description:
              "Language spoken by the person who will answer: the main language of the number's country unless the caller said otherwise, not the caller's own language.",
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
          requesterName: {
            type: 'string',
            description: 'The name Hablo gives when it says on whose behalf it calls.',
          },
          callAtLocal: {
            type: 'string',
            description:
              'Only if the caller wants the call at a certain time: the date and time where the call rings, YYYY-MM-DDTHH:MM (07:00 to 20:00 there).',
          },
        },
        required: ['targetName', 'targetPhone', 'targetLanguage', 'goal'],
      },
    },
    async run(args, context): Promise<ToolOutcome> {
      const parsed = draftSchema.safeParse(args);
      if (!parsed.success)
        return { content: `Error: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
      const { callAtLocal, ...fields } = parsed.data;
      const phone = normalizePhone(fields.targetPhone);
      const input = { ...fields, targetPhone: phone ?? fields.targetPhone };
      const place = { targetPhone: input.targetPhone, callerPhone: context.callerPhone };
      const chosen = callAtLocal === undefined ? null : chooseTime(callAtLocal, place, deps.clock.now());
      if (chosen?.ok === false) return { content: `Error: callAtLocal: ${chosen.problem}` };
      try {
        const existing = await current(context);
        const revised =
          existing?.status === 'draft'
            ? reviseMission(existing, input)
            : draftMission({
                id: deps.ids.next('ms'),
                callSid: context.callSid,
                requesterPhone: context.callerPhone,
                requesterLanguage: context.language,
                draft: input,
                now: deps.clock.now(),
                rememberCaller: remember,
              });
        const { chosenAt: _previous, ...unscheduled } = revised;
        const mission = chosen === null ? unscheduled : chooseCallTime(unscheduled, chosen.at);
        await deps.missions.save(mission);
        draftedAtTurn = context.callerTurns;
        const zone = chosenTimeZone(mission.targetPhone, context.callerPhone);
        return {
          content: [
            'Draft saved. Now read it back briefly in the caller’s language, then ask: "Shall I make the call?"',
            `Call: ${mission.targetName} at ${mission.targetPhone}, speaking ${languageName(mission.targetLanguage)}.`,
            `Goal: ${mission.goal}`,
            mission.facts.length > 0 ? `May share: ${mission.facts.join('; ')}` : 'May share: nothing extra.',
            mission.limits.length > 0 ? `Must not: ${mission.limits.join('; ')}` : '',
            chosen === null
              ? 'When: as soon as they hang up.'
              : `When: ${whenWords(context.language, chosen.at, context.callerPhone, mission.targetPhone)}`,
            `Local time there now: ${localClockText(deps.clock.now(), zone)}.`,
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
      const first = deps.dispatcher?.firstTryAt(confirmed) ?? null;
      if (first?.reason === 'requested') {
        const when = whenWords(context.language, first.at, context.callerPhone, confirmed.targetPhone);
        return {
          content: `Confirmed (mission ${confirmed.id}), for the time the caller chose.\nAt: ${when}\nTell the caller, in their language, that you will call ${confirmed.targetName} then (say when) and call them back at this number with the result. Ask if there is anything else.`,
        };
      }
      if (first !== null) {
        const when = whenWords(context.language, first.at, context.callerPhone, confirmed.targetPhone);
        return {
          content: `Confirmed (mission ${confirmed.id}), but ${confirmed.targetName} is closed right now.\nOpens: ${when}\nTell the caller, in their language, that you will call them when they open (say when), send a text then, and call them back at this number with the result. Ask if there is anything else.`,
        };
      }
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

  const forget: Tool = {
    spec: {
      name: 'forget_me',
      description:
        'Erase what Hablo remembers about this caller (name, contacts, past calls). Use it when they ask you to forget them or their data.',
      inputSchema: { type: 'object', properties: {} },
    },
    async run(_args, context): Promise<ToolOutcome> {
      if (deps.memory === undefined) return { content: 'Hablo keeps no memory of callers. Tell them so.' };
      if (!options.verified)
        return {
          content:
            'This number could not be verified, so nothing can be erased from this call. Tell them memories also expire on their own after 90 days, or they can ask again from their own phone.',
        };
      const erased = await deps.memory.forget(context.callerPhone);
      remember = false;
      const drafted = await current(context);
      if (drafted?.rememberCaller === true) {
        const { rememberCaller: _dropped, ...rest } = drafted;
        await deps.missions.save(rest);
      }
      return {
        content: erased
          ? 'Forgotten: Hablo no longer remembers this caller. Tell them, then ask if they need a call today.'
          : 'There was nothing remembered. Tell them, then ask if they need a call today.',
      };
    },
  };

  /** One of this caller's pending calls (ADR 0022), or why it cannot be touched. */
  const pendingOf = async (missionId: unknown, context: ToolContext): Promise<Mission | string> => {
    if (options.managesPending !== true)
      return 'This number could not be verified, so its pending calls cannot be changed from this call. Tell them so.';
    const mission = typeof missionId === 'string' ? await deps.missions.findById(missionId) : null;
    if (mission?.requesterPhone !== context.callerPhone || !isPending(mission))
      return 'Error: that is not one of their pending calls. Use a mission id from the list.';
    return mission;
  };

  const cancelPending: Tool = {
    spec: {
      name: 'cancel_pending',
      description: 'Cancel one of the caller’s calls that are waiting for a later try, when they ask to.',
      inputSchema: {
        type: 'object',
        properties: { missionId: { type: 'string', description: 'From the list of pending calls.' } },
        required: ['missionId'],
      },
    },
    async run(args, context): Promise<ToolOutcome> {
      const mission = await pendingOf(args['missionId'], context);
      if (typeof mission === 'string') return { content: mission };
      await deps.missions.save(cancelMission(mission));
      return {
        content: `Cancelled the call to ${mission.targetName}: Hablo will not call them. Tell the caller, then ask if there is anything else.`,
      };
    },
  };

  const reschedulePending: Tool = {
    spec: {
      name: 'reschedule_pending',
      description:
        'Move one of the caller’s pending calls to the time they ask for ("tomorrow at 7, when they open").',
      inputSchema: {
        type: 'object',
        properties: {
          missionId: { type: 'string', description: 'From the list of pending calls.' },
          localTime: {
            type: 'string',
            description: 'Date and time where the call rings, YYYY-MM-DDTHH:MM (07:00 to 20:00 there).',
          },
        },
        required: ['missionId', 'localTime'],
      },
    },
    async run(args, context): Promise<ToolOutcome> {
      const mission = await pendingOf(args['missionId'], context);
      if (typeof mission === 'string') return { content: mission };
      const local = typeof args['localTime'] === 'string' ? args['localTime'] : '';
      const chosen = chooseTime(
        local,
        { targetPhone: mission.targetPhone, callerPhone: context.callerPhone },
        deps.clock.now(),
      );
      if (!chosen.ok) return { content: `Error: ${chosen.problem}` };
      await deps.missions.save(chooseCallTime(mission, chosen.at));
      const when = whenWords(context.language, chosen.at, context.callerPhone, mission.targetPhone);
      return {
        content: `Moved the call to ${mission.targetName}.\nAt: ${when}\nTell the caller, in their language, when Hablo will call (say when), then ask if there is anything else.`,
      };
    },
  };

  const pendingTools = options.managesPending === true ? [cancelPending, reschedulePending] : [];
  return [draft, confirm, cancel, forget, ...pendingTools, setLanguageTool(), endCallTool()];
}
