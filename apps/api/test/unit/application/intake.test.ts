import { describe, expect, it } from 'vitest';

import { intakePrompt } from '../../../src/application/intake-prompt.js';
import { intakeTools } from '../../../src/application/tools/intake-tools.js';
import { type Tool, type ToolContext } from '../../../src/application/tools/tool.js';
import { type CallerProfile } from '../../../src/domain/caller-memory.js';
import { FixedClock, MemoryCallerMemory, MemoryMissions, SequentialIds } from '../../support/fakes.js';

function tools() {
  const missions = new MemoryMissions();
  const list = intakeTools({ missions, ids: new SequentialIds(), clock: new FixedClock() });
  const byName = (name: string): Tool => list.find((tool) => tool.spec.name === name)!;
  return { missions, byName };
}

const context = (callerTurns: number): ToolContext => ({
  callSid: 'CA1',
  callerPhone: '+525512345678',
  language: 'es-MX',
  callerTurns,
});

const clinic = {
  targetName: 'Clínica Lee',
  targetPhone: '+1 (415) 555-0134',
  targetLanguage: 'en-US',
  goal: 'Book a check-up next week, mornings only',
  facts: ['Patient: Ana Ruiz'],
  limits: ['Do not share insurance details'],
};

describe('intake tools', () => {
  it('drafts a mission with a normalized number and tells the model to read it back', async () => {
    const { missions, byName } = tools();
    const outcome = await byName('draft_mission').run(clinic, context(1));
    expect(outcome.content).toContain('Call: Clínica Lee at +14155550134, speaking English.');
    expect(outcome.content).toContain('Must not: Do not share insurance details');
    expect([...missions.items.values()]).toMatchObject([
      { id: 'ms_1', status: 'draft', requesterPhone: '+525512345678', requesterLanguage: 'es-MX' },
    ]);
  });

  it('revises the draft of the same call instead of creating another', async () => {
    const { missions, byName } = tools();
    await byName('draft_mission').run(clinic, context(1));
    const outcome = await byName('draft_mission').run(
      { ...clinic, goal: 'Cancel my appointment' },
      context(2),
    );
    expect(outcome.content).not.toContain('Error');
    expect(missions.items.size).toBe(1);
    expect(missions.items.get('ms_1')?.goal).toBe('Cancel my appointment');
  });

  it('returns validation problems so the model can ask the caller', async () => {
    const { byName } = tools();
    expect(
      (await byName('draft_mission').run({ ...clinic, targetPhone: '555 0134' }, context(1))).content,
    ).toMatch(/^Error: targetPhone must be a full international number/u);
    expect(
      (await byName('draft_mission').run({ ...clinic, targetLanguage: 'de-DE' }, context(1))).content,
    ).toMatch(/^Error: language must be one of/u);
  });

  it('confirms only after the caller answered the read-back (ADR 0005)', async () => {
    const { missions, byName } = tools();
    expect((await byName('confirm_mission').run({}, context(1))).content).toMatch(/no draft yet/u);
    await byName('draft_mission').run(clinic, context(1));
    expect((await byName('confirm_mission').run({}, context(1))).content).toMatch(/has not answered/u);
    expect((await byName('confirm_mission').run({}, context(2))).content).toMatch(
      /^Confirmed \(mission ms_1\)/u,
    );
    expect(missions.items.get('ms_1')).toMatchObject({
      status: 'confirmed',
      confirmedAt: '2026-12-10T18:00:00.000Z',
    });
    expect((await byName('confirm_mission').run({}, context(3))).content).toBe('Already confirmed.');
  });

  it('cancels, and a cancelled mission cannot be revised but a new one can be drafted', async () => {
    const { missions, byName } = tools();
    expect((await byName('cancel_mission').run({}, context(1))).content).toBe('There was nothing to cancel.');
    await byName('draft_mission').run(clinic, context(1));
    expect((await byName('cancel_mission').run({}, context(2))).content).toMatch(/^Cancelled/u);
    await byName('draft_mission').run(clinic, context(3));
    expect([...missions.items.values()].map((mission) => mission.status)).toEqual(['cancelled', 'draft']);
  });

  it('switches language and ends the call through effects', async () => {
    const { byName } = tools();
    expect(await byName('set_language').run({ language: 'pt-BR' }, context(1))).toMatchObject({
      effects: { switchLanguage: 'pt-BR' },
    });
    expect((await byName('set_language').run({ language: 'xx' }, context(1))).content).toMatch(/^Error/u);
    expect(await byName('end_call').run({ reason: 'caller-asked' }, context(1))).toMatchObject({
      effects: { endCall: 'caller-asked' },
    });
    expect(await byName('end_call').run({ reason: 7 }, context(1))).toMatchObject({
      effects: { endCall: 'completed' },
    });
  });
});

describe('intakePrompt', () => {
  it('is written for the ear, in the caller language, with the safety rules', () => {
    const prompt = intakePrompt({ language: 'es-MX', now: new Date('2026-12-10T18:05:00Z') });
    expect(prompt).toContain('the caller is speaking Spanish');
    expect(prompt).toContain('No markdown');
    expect(prompt).toContain('emergency');
    expect(prompt).toContain('2026-12-10 18:05');
  });
});

describe('memory in the intake (ADR 0019)', () => {
  const ana: CallerProfile = {
    name: 'Ana Ruiz',
    language: 'es-MX',
    contacts: [],
    history: [],
    updatedAt: '2026-12-09T18:00:00.000Z',
  };
  const withMemory = (verified: boolean) => {
    const missions = new MemoryMissions();
    const memory = new MemoryCallerMemory();
    const list = intakeTools(
      { missions, ids: new SequentialIds(), clock: new FixedClock(), memory },
      { verified },
    );
    const byName = (name: string): Tool => list.find((tool) => tool.spec.name === name)!;
    return { missions, memory, byName };
  };

  it('marks missions of verified callers to be remembered, and of others not', async () => {
    const verified = withMemory(true);
    await verified.byName('draft_mission').run(clinic, context(1));
    expect((await verified.missions.findByCallSid('CA1'))?.rememberCaller).toBe(true);
    const stranger = withMemory(false);
    await stranger.byName('draft_mission').run(clinic, context(1));
    expect((await stranger.missions.findByCallSid('CA1'))?.rememberCaller).toBeUndefined();
  });

  it('forgets a verified caller, including the call in progress', async () => {
    const { memory, missions, byName } = withMemory(true);
    await memory.remember('+525512345678', ana);
    await byName('draft_mission').run(clinic, context(1));
    expect((await byName('forget_me').run({}, context(2))).content).toMatch(/^Forgotten/u);
    expect(memory.profiles.size).toBe(0);
    expect((await missions.findByCallSid('CA1'))?.rememberCaller).toBeUndefined();
    await byName('draft_mission').run({ ...clinic, goal: 'Ask about prices' }, context(3));
    expect((await missions.findByCallSid('CA1'))?.rememberCaller).toBeUndefined();
    expect((await byName('forget_me').run({}, context(4))).content).toMatch(/nothing remembered/u);
  });

  it('erases nothing for an unverified caller ID, or when memory is off', async () => {
    const { memory, byName } = withMemory(false);
    await memory.remember('+525512345678', ana);
    expect((await byName('forget_me').run({}, context(1))).content).toMatch(/could not be verified/u);
    expect(memory.profiles.size).toBe(1);
    const off = intakeTools({
      missions: new MemoryMissions(),
      ids: new SequentialIds(),
      clock: new FixedClock(),
    });
    const forget = off.find((tool) => tool.spec.name === 'forget_me')!;
    expect((await forget.run({}, context(1))).content).toMatch(/keeps no memory/u);
  });

  it('briefs the model only when there is a memory', () => {
    const now = new Date('2026-12-10T18:00:00Z');
    expect(intakePrompt({ language: 'es-MX', now })).not.toContain('Memory of this caller');
    const prompt = intakePrompt({ language: 'es-MX', now, memory: ana });
    expect(prompt).toContain('- Name: Ana Ruiz. Prefers Spanish.');
    expect(prompt).toContain('  - none');
    expect(prompt).toContain('forget_me');
  });
});
