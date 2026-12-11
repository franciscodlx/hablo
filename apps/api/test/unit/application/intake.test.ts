import { describe, expect, it } from 'vitest';

import { intakePrompt } from '../../../src/application/intake-prompt.js';
import { intakeTools } from '../../../src/application/tools/intake-tools.js';
import { type Tool, type ToolContext } from '../../../src/application/tools/tool.js';
import { FixedClock, MemoryMissions, SequentialIds } from '../../support/fakes.js';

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
