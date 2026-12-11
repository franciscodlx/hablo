import { createHmac } from 'node:crypto';

import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { CallMe, type CallMeSettings } from '../../../src/application/call-me.js';
import { CallSession } from '../../../src/application/call-session.js';
import { type LiveEvent, missionView } from '../../../src/application/live.js';
import { LiveMissionRepository } from '../../../src/application/live-missions.js';
import { silentLogger } from '../../../src/application/ports.js';
import { ToolBox } from '../../../src/application/tools/tool.js';
import { confirmMission, draftMission, startCalling } from '../../../src/domain/mission.js';
import { decideFollowUp } from '../../../src/domain/outbound-policy.js';
import { SlidingWindowLimiter } from '../../../src/domain/rate-limit.js';
import { HmacLiveAccess, MemoryLiveFeed } from '../../../src/infrastructure/live/memory-live-feed.js';
import { TwilioVoiceTokens } from '../../../src/infrastructure/twilio/access-token.js';
import { registerWebApi, VoiceConversations } from '../../../src/presentation/web-api.js';
import {
  FakeCaller,
  FixedClock,
  instant,
  MemoryMissions,
  RecordingChannel,
  ScriptedModel,
  text,
  tool,
} from '../../support/fakes.js';

const clock = new FixedClock();
const line = (conversationId: string, n: number): LiveEvent => ({
  type: 'line',
  conversationId,
  callSid: conversationId,
  leg: 'intake',
  speaker: 'hablo',
  text: `line ${String(n)}`,
  at: '',
});
const mission = startCalling(
  confirmMission(
    draftMission({
      id: 'ms_1',
      callSid: 'CAintake',
      requesterPhone: '+525512345678',
      requesterLanguage: 'es-MX',
      draft: {
        targetName: 'Clinic',
        targetPhone: '+14155550134',
        targetLanguage: 'en-US',
        goal: 'Book a check-up',
        facts: [],
        limits: [],
      },
      now: clock.now(),
    }),
    clock.now(),
  ),
  clock.now(),
);

describe('MemoryLiveFeed', () => {
  it('keeps a bounded history and fans out to watchers until they leave', () => {
    const feed = new MemoryLiveFeed({ maxEvents: 2 });
    const seen: string[] = [];
    const leave = feed.subscribe('CA1', (event) => seen.push(event.type === 'line' ? event.text : ''));
    feed.subscribe('CA1', () => {
      throw new Error('broken watcher');
    });
    for (let n = 1; n <= 3; n += 1) feed.publish(line('CA1', n));
    expect(seen).toEqual(['line 1', 'line 2', 'line 3']);
    expect(feed.history('CA1').map((event) => (event.type === 'line' ? event.text : ''))).toEqual([
      'line 2',
      'line 3',
    ]);
    leave();
    feed.publish(line('CA1', 4));
    expect(seen).toHaveLength(3);
    expect(feed.history('nope')).toEqual([]);
  });

  it('knows the latest conversation and forgets old or excess ones', () => {
    let now = 0;
    const feed = new MemoryLiveFeed({ ttlMs: 100, maxConversations: 2, now: () => now });
    expect(feed.latest()).toBeNull();
    feed.publish(line('CA1', 1));
    now = 10;
    feed.publish(line('CA2', 1));
    expect(feed.latest()).toBe('CA2');
    now = 20;
    feed.publish(line('CA3', 1));
    expect(feed.history('CA1')).toEqual([]);
    now = 500;
    feed.publish(line('CA4', 1));
    expect(feed.history('CA2')).toEqual([]);
    expect(feed.latest()).toBe('CA4');
  });
});

describe('HmacLiveAccess', () => {
  it('issues keys bound to one conversation', () => {
    const access = new HmacLiveAccess('secret');
    const key = access.keyFor('CA1');
    expect(key).toHaveLength(32);
    expect(access.canWatch('CA1', key)).toBe(true);
    expect(access.canWatch('CA2', key)).toBe(false);
    expect(access.canWatch('CA1', 'short')).toBe(false);
    expect(new HmacLiveAccess('other').canWatch('CA1', key)).toBe(false);
  });
});

describe('TwilioVoiceTokens', () => {
  it('signs a Twilio access token with a voice grant', () => {
    const tokens = new TwilioVoiceTokens(
      {
        accountSid: 'AC1',
        apiKeySid: 'SK1',
        apiKeySecret: 'shh',
        outgoingApplicationSid: 'AP1',
        ttlSeconds: 600,
      },
      () => 1_800_000_000_000,
    );
    const { token, expiresInSeconds } = tokens.issue('hablo-web-abc');
    expect(expiresInSeconds).toBe(600);
    const [header, payload, signature] = token.split('.') as [string, string, string];
    expect(createHmac('sha256', 'shh').update(`${header}.${payload}`).digest('base64url')).toBe(signature);
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'HS256',
      typ: 'JWT',
      cty: 'twilio-fpa;v=1',
    });
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({
      jti: 'SK1-1800000000',
      iss: 'SK1',
      sub: 'AC1',
      iat: 1_800_000_000,
      exp: 1_800_000_600,
      grants: {
        identity: 'hablo-web-abc',
        voice: { incoming: { allow: true }, outgoing: { application_sid: 'AP1' } },
      },
    });
    expect(
      new TwilioVoiceTokens({
        accountSid: 'AC1',
        apiKeySid: 'SK1',
        apiKeySecret: 's',
        outgoingApplicationSid: 'AP1',
      }).issue('x').expiresInSeconds,
    ).toBe(3600);
  });
});

describe('SlidingWindowLimiter', () => {
  it('allows `limit` hits per window and per key', () => {
    const limiter = new SlidingWindowLimiter(2, 1000);
    expect([limiter.allow('a', 0), limiter.allow('a', 10), limiter.allow('a', 20)]).toEqual([
      true,
      true,
      false,
    ]);
    expect(limiter.allow('b', 20)).toBe(true);
    expect(limiter.allow('a', 1011)).toBe(true);
  });
});

describe('CallMe (ADR 0015)', () => {
  const settings: CallMeSettings = {
    accessCode: 'judge-2027',
    from: '+15550001111',
    allowedPrefixes: ['+1', '+52'],
    habloNumbers: ['+15550001111'],
    answerUrl: (language) => `https://h/twilio/voice?lang=${language}`,
    statusCallbackUrl: 'https://h/twilio/outbound/status',
    ringTimeoutSeconds: 25,
    timeLimitSeconds: 600,
    dailyLimit: 30,
  };
  const make = (overrides: Partial<CallMeSettings> = {}) => {
    const caller = new FakeCaller();
    return {
      caller,
      callMe: new CallMe({ caller, clock, logger: silentLogger, settings: { ...settings, ...overrides } }),
    };
  };
  const ask = (callMe: CallMe, phone: string, code = 'judge-2027', ip = '1.1.1.1') =>
    callMe.request({ phone, language: 'es-MX', code, ip });

  it('calls the number with an intake that greets in the chosen language', async () => {
    const { caller, callMe } = make();
    expect(await ask(callMe, '+52 55 1234 5678')).toEqual({ ok: true, callSid: 'CAout1' });
    expect(caller.calls[0]).toMatchObject({
      leg: 'intake',
      to: '+525512345678',
      answerUrl: 'https://h/twilio/voice?lang=es-MX',
      machineDetection: false,
    });
  });

  it('refuses wrong codes, bad or forbidden numbers, and too many calls', async () => {
    const { callMe } = make();
    expect(await ask(callMe, '+525512345678', 'wrong')).toEqual({ ok: false, reason: 'bad-code' });
    expect(await ask(callMe, '5512345678')).toEqual({ ok: false, reason: 'bad-number' });
    expect(await ask(callMe, '+447700900123')).toEqual({ ok: false, reason: 'not-allowed' });
    expect(await ask(callMe, '+15550001111')).toEqual({ ok: false, reason: 'not-allowed' });
    expect(await ask(callMe, '+1 876 555 0134')).toEqual({ ok: false, reason: 'not-allowed' });
    await ask(callMe, '+525500000001', 'judge-2027', '9.9.9.9');
    await ask(callMe, '+525500000001', 'judge-2027', '8.8.8.8');
    expect(await ask(callMe, '+525500000001', 'judge-2027', '7.7.7.7')).toEqual({
      ok: false,
      reason: 'too-many',
    });
    await ask(callMe, '+525500000002', 'judge-2027', '6.6.6.6');
    await ask(callMe, '+525500000003', 'judge-2027', '6.6.6.6');
    await ask(callMe, '+525500000004', 'judge-2027', '6.6.6.6');
    expect(await ask(callMe, '+525500000005', 'judge-2027', '6.6.6.6')).toEqual({
      ok: false,
      reason: 'too-many',
    });
  });

  it('caps the calls of a whole day, whoever asks (ADR 0017)', async () => {
    const { callMe } = make({ dailyLimit: 2 });
    expect(await ask(callMe, '+525500000011', 'judge-2027', '1.0.0.1')).toMatchObject({ ok: true });
    expect(await ask(callMe, '+525500000012', 'judge-2027', '1.0.0.2')).toMatchObject({ ok: true });
    expect(await ask(callMe, '+525500000013', 'judge-2027', '1.0.0.3')).toEqual({
      ok: false,
      reason: 'too-many',
    });
  });

  it('is off without an access code, and reports carrier failures', async () => {
    expect(await ask(make({ accessCode: '' }).callMe, '+525512345678', '')).toEqual({
      ok: false,
      reason: 'disabled',
    });
    const { caller, callMe } = make();
    caller.failWith = new Error('Geo permissions');
    expect(await ask(callMe, '+525512345678')).toEqual({ ok: false, reason: 'failed' });
  });
});

describe('live missions and lines (ADR 0014)', () => {
  it('announces each saved mission without raw phone numbers', async () => {
    const feed = new MemoryLiveFeed();
    const repository = new LiveMissionRepository(new MemoryMissions(), feed, () => clock.now());
    await repository.save(mission);
    const [event] = feed.history('CAintake');
    expect(event).toMatchObject({
      type: 'mission',
      mission: { id: 'ms_1', status: 'calling', targetPhone: '+14•••••0134' },
    });
    expect(JSON.stringify(event)).not.toContain('+525512345678');
    expect(await repository.findById('ms_1')).not.toBeNull();
    expect(await repository.findByCallSid('CAintake')).not.toBeNull();
    expect(await repository.recent(1)).toHaveLength(1);
    expect(await repository.dialsSince('+525512345678', new Date(0))).toBe(1);
    expect(missionView({ ...mission, notifiedAt: 'x' }).notified).toBe(true);
  });

  it('a session reports every line: greeting, caller, keys, Hablo and notes', async () => {
    const lines: string[] = [];
    const press = {
      spec: { name: 'press', description: '', inputSchema: {} },
      run: () => Promise.resolve({ content: 'ok', effects: { sendDigits: '1', quiet: true } }),
    };
    const session = new CallSession({
      call: { callSid: 'CA', callerPhone: '+1', language: 'en-US', greeting: 'Hi, I am Hablo.' },
      model: new ScriptedModel([[tool('press')], [], [text('Thanks.')], ['fail']]),
      tools: new ToolBox([press]),
      channel: new RecordingChannel(),
      clock,
      logger: silentLogger,
      systemPrompt: () => 'p',
      wait: instant,
      onLine: (speaker, said) => lines.push(`${speaker}: ${said}`),
    });
    await session.onCallerSpeech('Press 1 for appointments');
    await session.onNote('Ana answered: Feb 1');
    await session.onCallerSpeech('Hello?');
    expect(lines).toEqual([
      'hablo: Hi, I am Hablo.',
      'caller: Press 1 for appointments',
      'keys: 1',
      'note: Ana answered: Feb 1',
      'hablo: Thanks.',
      'caller: Hello?',
      "hablo: Sorry, I'm having a technical problem. Please give me a moment and say that again.",
    ]);
  });

  it('browser clients Hablo issued can be called back', () => {
    const rules = {
      mode: 'simulated' as const,
      habloNumbers: [],
      demoNumber: null,
      allowedPrefixes: [],
      dailyLimit: 0,
    };
    expect(decideFollowUp({ ...mission, requesterPhone: 'client:hablo-web-0123456789ab' }, rules).ok).toBe(
      true,
    );
    expect(decideFollowUp({ ...mission, requesterPhone: 'client:someone-else' }, rules).ok).toBe(false);
  });
});

describe('web API with voice and call-me configured', () => {
  function app() {
    const server = express();
    server.set('trust proxy', true);
    const caller = new FakeCaller();
    const conversations = new VoiceConversations();
    registerWebApi(server, {
      feed: new MemoryLiveFeed(),
      access: new HmacLiveAccess('secret'),
      logger: silentLogger,
      voiceTokens: { issue: (identity) => ({ token: `token-for-${identity}`, expiresInSeconds: 60 }) },
      callMe: new CallMe({
        caller,
        clock,
        logger: silentLogger,
        settings: {
          accessCode: 'judge-2027',
          from: '+15550001111',
          allowedPrefixes: ['+52'],
          habloNumbers: [],
          answerUrl: () => 'https://h/twilio/voice',
          statusCallbackUrl: 'https://h/status',
          ringTimeoutSeconds: 25,
          timeLimitSeconds: 600,
          dailyLimit: 30,
        },
      }),
      phoneNumber: '+15550001111',
      voiceConversations: conversations,
    });
    return { server, conversations };
  }

  it('hands out voice tokens and finds the conversation a browser identity started', async () => {
    const { server, conversations } = app();
    const config = await request(server).get('/api/config').expect(200);
    expect(config.body).toMatchObject({
      voice: true,
      callMe: true,
      textCalls: false,
      phoneNumber: '+15550001111',
    });
    await request(server).post('/api/text-calls').send({}).expect(404);
    await request(server).post('/api/text-calls/x/lines/y/say').send({ text: 'hi' }).expect(404);

    const issued = await request(server).post('/api/voice-token').expect(200);
    const { identity, watchKey, token } = issued.body as {
      identity: string;
      watchKey: string;
      token: string;
    };
    expect(identity).toMatch(/^hablo-web-[0-9a-f]{12}$/u);
    expect(token).toBe(`token-for-${identity}`);
    await request(server).get(`/api/voice-calls/${identity}?key=${watchKey}`).expect(404);
    conversations.record('+15551234567', 'CAphone');
    conversations.record(`client:${identity}`, 'CAweb');
    const found = await request(server).get(`/api/voice-calls/${identity}?key=${watchKey}`).expect(200);
    expect(found.body.conversationId).toBe('CAweb');
    await request(server).get(`/api/voice-calls/${identity}?key=nope`).expect(403);
    for (let i = 0; i < 9; i += 1) await request(server).post('/api/voice-token');
    await request(server).post('/api/voice-token').expect(429);
  });

  it('places "call me" calls and maps refusals to HTTP statuses', async () => {
    const { server } = app();
    const ok = await request(server)
      .post('/api/call-me')
      .send({ phone: '+525512345678', language: 'es-MX', code: 'judge-2027' })
      .expect(201);
    expect(ok.body).toMatchObject({ conversationId: 'CAout1' });
    await request(server).post('/api/call-me').send({ phone: '+525512345678', code: 'nope' }).expect(403);
    await request(server)
      .post('/api/call-me')
      .send({ phone: '+15551234567', code: 'judge-2027' })
      .expect(400);
    await request(server).post('/api/call-me').send({ phone: 42 }).expect(400);
  });
});
