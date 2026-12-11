import { describe, expect, it } from 'vitest';

import { type LiveEvent } from '../../../src/application/live.js';
import { type LanguageModel, silentLogger } from '../../../src/application/ports.js';
import { SmsReplies } from '../../../src/application/sms-replies.js';
import {
  confirmMission,
  draftMission,
  type Mission,
  scheduleRetry,
  startCalling,
} from '../../../src/domain/mission.js';
import { RuleLanguageModel } from '../../../src/infrastructure/llm/rule-language-model.js';
import { FixedClock, MemoryMissions, ScriptedModel } from '../../support/fakes.js';

// Thursday 2026-12-10, 10:00 in San Francisco.
const clock = new FixedClock();
const ANA = '+525512345678';

function waiting(requester = ANA, id = 'ms_1'): Mission {
  const now = clock.now();
  const yes = confirmMission(
    draftMission({
      id,
      callSid: `CA-${id}`,
      requesterPhone: requester,
      requesterLanguage: 'es-MX',
      draft: {
        targetName: 'la clínica Sunrise',
        targetPhone: '+14155550134',
        targetLanguage: 'en-US',
        goal: 'Book a check-up',
        facts: [],
        limits: [],
      },
      now,
    }),
    now,
  );
  return scheduleRetry(startCalling(yes, now), 'busy', new Date(now.getTime() + 600_000));
}

function harness(model: LanguageModel = new RuleLanguageModel(0)) {
  const missions = new MemoryMissions();
  const events: LiveEvent[] = [];
  const replies = new SmsReplies({
    missions,
    model,
    clock,
    logger: silentLogger,
    feed: { publish: (event) => events.push(event) },
    timeoutMs: 200,
  });
  const text = (body: string, from = ANA) => replies.receive({ from, to: '+15550001111', body });
  return { missions, events, text };
}

describe('replies to the retry SMS (ADR 0023)', () => {
  it('cancels with a plain word, no model needed', async () => {
    const { missions, events, text } = harness(new ScriptedModel([['fail']]));
    await missions.save(waiting());
    expect(await text('Cancelar')).toBe('Hablo: listo, cancelé tu llamada a la clínica Sunrise.');
    expect(await missions.findById('ms_1')).toMatchObject({ status: 'cancelled' });
    expect(events.map((event) => event.type === 'sms' && [event.direction, event.body])).toEqual([
      ['in', 'Cancelar'],
      ['out', 'Hablo: listo, cancelé tu llamada a la clínica Sunrise.'],
    ]);
  });

  it('moves the call to the time the model reads in the reply', async () => {
    const { missions, text } = harness();
    await missions.save(waiting());
    expect(await text('mejor mañana a las 7')).toBe(
      'Hablo: listo, llamo a la clínica Sunrise el viernes, 9:00 a.m. GMT-6.',
    );
    expect(await missions.findById('ms_1')).toMatchObject({
      status: 'scheduled',
      failure: 'requested',
      nextAttemptAt: '2026-12-11T15:00:00.000Z',
    });
  });

  it('refuses a night time, and says what it understands otherwise', async () => {
    const { missions, text } = harness();
    await missions.save(waiting());
    expect(await text('mañana a las 5')).toMatch(/^Hablo: solo llamo de 7 a 20 h/u);
    expect(await text('¿quién eres?')).toBe(
      'Hablo: perdón, no te entendí. Responde CANCELAR o una nueva hora, como «mañana 7».',
    );
    expect(await missions.findById('ms_1')).toMatchObject({ status: 'scheduled', failure: 'busy' });
  });

  it('does not understand when the model fails or is slow', async () => {
    const { missions, text } = harness(new ScriptedModel([['fail'], ['wait']]));
    await missions.save(waiting());
    expect(await text('el lunes')).toMatch(/no te entendí/u);
    expect(await text('el martes')).toMatch(/no te entendí/u);
  });

  it('leaves Twilio keywords to Twilio; CANCEL also cancels the pending call', async () => {
    const { missions, text } = harness();
    await missions.save(waiting());
    expect(await text('HELP')).toBeNull();
    expect(await text('stop')).toBeNull();
    expect(await missions.findById('ms_1')).toMatchObject({ status: 'scheduled' });
    expect(await text('CANCEL')).toBeNull();
    expect(await missions.findById('ms_1')).toMatchObject({ status: 'cancelled' });
  });

  it('only touches the sender’s own calls, and says when there is none', async () => {
    const { missions, text } = harness();
    await missions.save(waiting('+525599999999', 'ms_other'));
    expect(await text('Cancelar')).toBe(
      'Hablo: no tengo llamadas pendientes para este número. Llámame para pedir una.',
    );
    expect(await text('Cancel call', '+14155550100')).toMatch(/^Hablo: there is no pending call/u);
    expect(await missions.findById('ms_other')).toMatchObject({ status: 'scheduled' });
  });

  it('limits how often one number can text', async () => {
    const { text } = harness();
    for (let index = 0; index < 10; index += 1) expect(await text('hola')).not.toBeNull();
    expect(await text('hola')).toBeNull();
  });
});
