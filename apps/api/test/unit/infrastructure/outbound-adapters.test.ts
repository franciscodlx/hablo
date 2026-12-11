import { describe, expect, it } from 'vitest';

import { missionPrompt } from '../../../src/application/mission-prompt.js';
import { type LlmEvent, type LlmRequest } from '../../../src/application/ports.js';
import { receptionistPrompt } from '../../../src/application/receptionist.js';
import { confirmMission, draftMission, startCalling } from '../../../src/domain/mission.js';
import { RuleLanguageModel } from '../../../src/infrastructure/llm/rule-language-model.js';
import { SqliteMissionRepository } from '../../../src/infrastructure/persistence/sqlite-mission-repository.js';
import { TwilioApiError, TwilioRestCaller } from '../../../src/infrastructure/twilio/twilio-rest-caller.js';

const now = new Date('2026-12-10T18:00:00Z');
const mission = startCalling(
  confirmMission(
    draftMission({
      id: 'ms_1',
      callSid: 'CA1',
      requesterPhone: '+525512345678',
      requesterLanguage: 'es-MX',
      draft: {
        targetName: 'Clinic',
        targetPhone: '+14155550134',
        targetLanguage: 'en-US',
        goal: 'Book a check-up next week.',
        facts: [],
        limits: [],
        requesterName: 'Ana Ruiz',
      },
      now,
    }),
    now,
  ),
  now,
);

const request = {
  to: '+14155550134',
  from: '+15550001111',
  answerUrl: 'https://h/twilio/outbound?mission=ms_1',
  statusCallbackUrl: 'https://h/twilio/outbound/status?mission=ms_1',
  timeoutSeconds: 25,
  timeLimitSeconds: 600,
  machineDetection: true,
};

describe('TwilioRestCaller', () => {
  it('creates the call with basic auth, webhook, status callback and machine detection', async () => {
    let sent: { url: string; init: RequestInit } | null = null;
    const fakeFetch = ((url: string, init: RequestInit) => {
      sent = { url, init };
      return Promise.resolve(Response.json({ sid: 'CA123' }, { status: 201 }));
    }) as unknown as typeof fetch;
    const caller = new TwilioRestCaller({ accountSid: 'AC1', authToken: 'secret' }, fakeFetch);
    expect(await caller.placeCall(request)).toEqual({ callSid: 'CA123' });
    expect(sent!.url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Calls.json');
    expect((sent!.init.headers as Record<string, string>)['Authorization']).toBe(
      `Basic ${Buffer.from('AC1:secret').toString('base64')}`,
    );
    const form = new URLSearchParams(sent!.init.body as string);
    expect(Object.fromEntries(form)).toEqual({
      To: '+14155550134',
      From: '+15550001111',
      Url: 'https://h/twilio/outbound?mission=ms_1',
      Method: 'POST',
      StatusCallback: 'https://h/twilio/outbound/status?mission=ms_1',
      StatusCallbackMethod: 'POST',
      Timeout: '25',
      TimeLimit: '600',
      MachineDetection: 'Enable',
    });
  });

  it('omits machine detection when off, and surfaces Twilio errors', async () => {
    let body = '';
    const fakeFetch = ((_url: string, init: RequestInit) => {
      body = init.body as string;
      return Promise.resolve(Response.json({ code: 21215, message: 'Geo permissions' }, { status: 400 }));
    }) as unknown as typeof fetch;
    const caller = new TwilioRestCaller(
      { accountSid: 'AC1', authToken: 's', apiBaseUrl: 'https://x/' },
      fakeFetch,
    );
    await expect(caller.placeCall({ ...request, machineDetection: false })).rejects.toThrow(
      new TwilioApiError(400, 21215, 'Geo permissions'),
    );
    expect(body).not.toContain('MachineDetection');
    const empty = new TwilioRestCaller({ accountSid: 'AC1', authToken: 's' }, () =>
      Promise.resolve(new Response('oops', { status: 500 })),
    );
    await expect(empty.placeCall(request)).rejects.toThrow(/no call sid returned/u);
  });
});

describe('SqliteMissionRepository.dialsSince', () => {
  it('counts the dials of a caller since a moment', async () => {
    const repository = new SqliteMissionRepository(':memory:');
    await repository.save(mission);
    await repository.save({ ...mission, id: 'ms_2', attempts: 2 });
    await repository.save({ ...mission, id: 'ms_3', requesterPhone: '+1999' });
    expect(await repository.dialsSince('+525512345678', new Date('2026-12-10T00:00:00Z'))).toBe(3);
    expect(await repository.dialsSince('+525512345678', new Date('2026-12-11T00:00:00Z'))).toBe(0);
    repository.close();
  });
});

describe('RuleLanguageModel · mission and receptionist personas', () => {
  const model = new RuleLanguageModel();
  const run = async (system: string, messages: LlmRequest['messages']): Promise<LlmEvent[]> => {
    const events: LlmEvent[] = [];
    for await (const event of model.respond({ system, messages, tools: [] }, new AbortController().signal))
      events.push(event);
    return events;
  };
  const spoken = (events: LlmEvent[]) =>
    events.map((event) => (event.type === 'text' ? event.delta : '')).join('');
  const brief = missionPrompt(mission, now);
  const desk = receptionistPrompt(now);

  it('the mission agent states the goal, takes a slot, reports and says goodbye', async () => {
    expect(spoken(await run(brief, [{ role: 'user', text: 'Clinic, hello?' }]))).toBe(
      "I'm calling to book a check-up next week.",
    );
    const asked = { role: 'assistant' as const, text: "I'm calling to book a check-up.", toolCalls: [] };
    expect(spoken(await run(brief, [asked, { role: 'user', text: 'I have Friday at 4:00 PM.' }]))).toBe(
      'Friday at 4:00 PM works well. Please book it under Ana Ruiz.',
    );
    expect(spoken(await run(brief, [asked, { role: 'user', text: 'Hmm?' }]))).toBe(
      'Could you tell me what is possible?',
    );
    expect(
      await run(brief, [{ role: 'user', text: "You're all set: Friday at 4:00 PM. Code SF-1234." }]),
    ).toMatchObject([
      {
        type: 'tool-call',
        call: {
          name: 'report_outcome',
          arguments: { summary: 'Booked Friday at 4:00 PM, confirmation SF-1234.' },
        },
      },
    ]);
    const reported = await run(brief, [{ role: 'tool', callId: 'c', name: 'report_outcome', content: 'ok' }]);
    expect(reported.at(-1)).toMatchObject({ type: 'tool-call', call: { name: 'end_call' } });
    expect(await run(brief, [{ role: 'tool', callId: 'c', name: 'end_call', content: 'ok' }])).toEqual([]);
  });

  it('the receptionist offers slots, books and says goodbye', async () => {
    expect(spoken(await run(desk, [{ role: 'user', text: 'I want an appointment' }]))).toMatch(
      /^Sure\. I have Tuesday/u,
    );
    expect(
      spoken(
        await run(desk, [{ role: 'user', text: 'Thursday at 10:30 AM works, book it under Ana Ruiz.' }]),
      ),
    ).toBe(
      "You're all set: Thursday at 10:30 AM for Ana Ruiz. Your confirmation code is SF-4821. Anything else?",
    );
    expect(spoken(await run(desk, [{ role: 'user', text: 'Hi there' }]))).toBe(
      'Of course. How can I help you today?',
    );
    expect((await run(desk, [{ role: 'user', text: 'Thanks, goodbye' }])).at(-1)).toMatchObject({
      type: 'tool-call',
      call: { name: 'end_call' },
    });
    expect(await run(desk, [{ role: 'tool', callId: 'c', name: 'end_call', content: 'ok' }])).toEqual([]);
  });
});
