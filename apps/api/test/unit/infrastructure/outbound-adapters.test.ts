import { describe, expect, it } from 'vitest';

import {
  callbackPrompt,
  consultPrompt,
  simulatedCallerPrompt,
} from '../../../src/application/follow-up-prompts.js';
import { missionPrompt } from '../../../src/application/mission-prompt.js';
import { type LlmEvent, type LlmRequest } from '../../../src/application/ports.js';
import { DEMO_CLINIC, receptionistPrompt } from '../../../src/application/receptionist.js';
import { confirmMission, draftMission, recordOutcome, startCalling } from '../../../src/domain/mission.js';
import { RuleLanguageModel } from '../../../src/infrastructure/llm/rule-language-model.js';
import { SqliteMissionRepository } from '../../../src/infrastructure/persistence/sqlite-mission-repository.js';
import { TwilioMessenger } from '../../../src/infrastructure/twilio/twilio-messenger.js';
import { TwilioCallRecorder } from '../../../src/infrastructure/twilio/twilio-call-recorder.js';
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
  leg: 'mission' as const,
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

  it('waits for the end of a voicemail greeting when a message is to be left (ADR 0026)', async () => {
    let body = '';
    const fakeFetch = ((_url: string, init: RequestInit) => {
      body = init.body as string;
      return Promise.resolve(Response.json({ sid: 'CA9' }, { status: 201 }));
    }) as unknown as typeof fetch;
    const caller = new TwilioRestCaller({ accountSid: 'AC1', authToken: 's' }, fakeFetch);
    await caller.placeCall({ ...request, leg: 'callback', leaveMessage: true });
    expect(new URLSearchParams(body).get('MachineDetection')).toBe('DetectMessageEnd');
  });

  it('starts a two-channel recording of a call in progress (ADR 0027)', async () => {
    let sent: { url: string; init: RequestInit } | null = null;
    const ok = ((url: string, init: RequestInit) => {
      sent = { url, init };
      return Promise.resolve(Response.json({ sid: 'RE1' }, { status: 201 }));
    }) as unknown as typeof fetch;
    await new TwilioCallRecorder({ accountSid: 'AC1', authToken: 's' }, ok).start('CA42');
    expect(sent!.url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Calls/CA42/Recordings.json');
    expect(Object.fromEntries(new URLSearchParams(sent!.init.body as string))).toEqual({
      RecordingChannels: 'dual',
      RecordingTrack: 'both',
    });
    const refused = new TwilioCallRecorder({ accountSid: 'AC1', authToken: 's' }, () =>
      Promise.resolve(Response.json({ code: 21220, message: 'Call is not in-progress' }, { status: 400 })),
    );
    await expect(refused.start('CA42')).rejects.toThrow(
      new TwilioApiError(400, 21220, 'Call is not in-progress'),
    );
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
    expect(await repository.dialsSince(null, new Date('2026-12-10T00:00:00Z'))).toBe(4);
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
    const booking = { role: 'user' as const, text: 'Thursday at 10:30 AM works, book it under Ana Ruiz.' };
    expect(spoken(await run(desk, [booking]))).toBe(
      'Happy to. Since Ana Ruiz is a new patient, I need the date of birth first.',
    );
    expect(
      spoken(await run(desk, [booking, { role: 'user', text: 'One moment, let me check with Ana.' }])),
    ).toBe("Sure, I'll hold.");
    expect(
      spoken(await run(desk, [booking, { role: 'user', text: 'The date of birth is February 1, 1960.' }])),
    ).toBe(
      "Thank you. You're all set: Thursday at 10:30 AM for Ana Ruiz. Your confirmation code is SF-4821. Anything else?",
    );
    expect(spoken(await run(desk, [{ role: 'user', text: '(pressed 1)' }]))).toBe(DEMO_CLINIC.maya);
    expect(spoken(await run(desk, [{ role: 'user', text: '(pressed 2)' }]))).toMatch(/^Billing is closed/u);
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

describe('TwilioMessenger', () => {
  it('sends the SMS with basic auth, and surfaces Twilio errors', async () => {
    let sent: { url: string; init: RequestInit } | null = null;
    const ok = ((url: string, init: RequestInit) => {
      sent = { url, init };
      return Promise.resolve(Response.json({ sid: 'SM1' }, { status: 201 }));
    }) as unknown as typeof fetch;
    await new TwilioMessenger({ accountSid: 'AC1', authToken: 's' }, ok).sendSms({
      to: '+52',
      from: '+1',
      body: 'Hola',
    });
    expect(sent!.url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json');
    expect(Object.fromEntries(new URLSearchParams(sent!.init.body as string))).toEqual({
      To: '+52',
      From: '+1',
      Body: 'Hola',
    });

    const rejected = (() =>
      Promise.resolve(
        Response.json({ code: 30034, message: 'Unregistered 10DLC' }, { status: 400 }),
      )) as unknown as typeof fetch;
    await expect(
      new TwilioMessenger({ accountSid: 'AC1', authToken: 's', apiBaseUrl: 'https://x' }, rejected).sendSms({
        to: '+1',
        from: '+1',
        body: 'x',
      }),
    ).rejects.toThrow(new TwilioApiError(400, 30034, 'Unregistered 10DLC'));
    const empty = (() => Promise.resolve(new Response('', { status: 500 }))) as unknown as typeof fetch;
    await expect(
      new TwilioMessenger({ accountSid: 'AC1', authToken: 's' }, empty).sendSms({
        to: '+1',
        from: '+1',
        body: 'x',
      }),
    ).rejects.toThrow(/message not sent/u);
  });
});

describe('RuleLanguageModel · consult, callback and simulated caller (English)', () => {
  const model = new RuleLanguageModel();
  const run = async (system: string, messages: LlmRequest['messages']): Promise<LlmEvent[]> => {
    const events: LlmEvent[] = [];
    for await (const event of model.respond({ system, messages, tools: [] }, new AbortController().signal))
      events.push(event);
    return events;
  };
  const spoken = (events: LlmEvent[]) =>
    events.map((event) => (event.type === 'text' ? event.delta : '')).join('');
  const english = { ...mission, requesterLanguage: 'en-US' as const };

  it('consult: asks, relays, says bye', async () => {
    const system = consultPrompt(english, 'DOB?', now);
    expect(spoken(await run(system, [{ role: 'user', text: 'Hello?' }]))).toBe('What is your date of birth?');
    const asked = { role: 'assistant' as const, text: 'What is your date of birth?', toolCalls: [] };
    expect(await run(system, [asked, { role: 'user', text: 'Feb 1' }])).toMatchObject([
      { type: 'tool-call', call: { name: 'relay_answer', arguments: { answer: 'Feb 1' } } },
    ]);
    expect(
      spoken(await run(system, [{ role: 'tool', callId: 'c', name: 'relay_answer', content: 'ok' }])),
    ).toMatch(/^Thanks/u);
    expect(await run(system, [{ role: 'tool', callId: 'c', name: 'end_call', content: 'ok' }])).toEqual([]);
  });

  it('callback: reports, then says goodbye', async () => {
    const done = recordOutcome(
      english,
      { status: 'achieved', summary: 'Booked.', callerSummary: 'Booked Tuesday.', details: [] },
      now,
    );
    const system = callbackPrompt(done, now);
    // The opening is played on pick-up (ADR 0026): the result follows the caller's first words.
    const opening = {
      role: 'assistant' as const,
      text: 'Hi, this is Hablo, calling you back.',
      toolCalls: [],
    };
    expect(spoken(await run(system, [opening, { role: 'user', text: 'Hello?' }]))).toBe(
      'Booked Tuesday. Any questions?',
    );
    const reported = { role: 'assistant' as const, text: 'Booked Tuesday.', toolCalls: [] };
    expect(spoken(await run(system, [opening, reported, { role: 'user', text: 'No, thanks' }]))).toBe(
      'My pleasure. Goodbye!',
    );
    expect(await run(system, [{ role: 'tool', callId: 'c', name: 'end_call', content: 'ok' }])).toEqual([]);
  });

  it('simulated caller: answers, thanks, and hangs up on goodbye', async () => {
    const system = simulatedCallerPrompt('en-US', 'Ana', now);
    expect(spoken(await run(system, [{ role: 'user', text: 'What is your date of birth?' }]))).toBe(
      'February 1st, 1960.',
    );
    expect(spoken(await run(system, [{ role: 'user', text: 'Your appointment is booked.' }]))).toBe(
      'Perfect, thank you.',
    );
    expect((await run(system, [{ role: 'user', text: 'Goodbye!' }])).at(-1)).toMatchObject({
      call: { name: 'end_call' },
    });
    expect(await run(system, [{ role: 'tool', callId: 'c', name: 'end_call', content: 'ok' }])).toEqual([]);
  });
});
