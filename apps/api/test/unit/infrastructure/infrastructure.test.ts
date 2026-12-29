import { getEventListeners } from 'node:events';

import { describe, expect, it } from 'vitest';

import { type LlmEvent, type LlmRequest } from '../../../src/application/ports.js';
import { draftMission, confirmMission } from '../../../src/domain/mission.js';
import { MuseError, MuseLanguageModel } from '../../../src/infrastructure/llm/muse-language-model.js';
import { RuleLanguageModel } from '../../../src/infrastructure/llm/rule-language-model.js';
import { serverSentEvents } from '../../../src/infrastructure/llm/server-sent-events.js';
import { SqliteMissionRepository } from '../../../src/infrastructure/persistence/sqlite-mission-repository.js';
import { MemoryTicketStore, randomIds, systemClock } from '../../../src/infrastructure/system.js';

function stream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) items.push(item);
  return items;
}

describe('serverSentEvents', () => {
  it('yields data payloads across chunk boundaries, CRLF and multi-line data', async () => {
    const events = await collect(
      serverSentEvents(
        stream([': comment\n', 'data: {"a"', ':1}\r\n\r\n', 'data: one\ndata: two\n\n', 'data: tail']),
      ),
    );
    expect(events).toEqual(['{"a":1}', 'one\ntwo', 'tail']);
  });
});

describe('MuseLanguageModel', () => {
  it('gives up on a reply that never finishes, so a call is never left mute (ADR 0026)', async () => {
    // A stream that sends nothing and never ends, until aborted.
    const stalled = ((_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason as Error);
        });
      })) as unknown as typeof fetch;
    const model = new MuseLanguageModel(
      {
        baseUrl: 'https://api.meta.ai/v1',
        apiKey: 'key',
        model: 'muse-spark-1.3',
        reasoningEffort: 'minimal',
        maxCompletionTokens: 300,
        timeoutMs: 30,
      },
      stalled,
    );
    await expect(collect(model.respond(request, new AbortController().signal))).rejects.toThrow();
  });

  it('drops a preamble chunk glued to the reply, and keeps a reply streamed word by word (ADR 0026)', async () => {
    const stream = (chunks: readonly string[]) =>
      (() =>
        Promise.resolve(
          new Response(
            chunks
              .map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
              .join('') + 'data: [DONE]\n\n',
            { status: 200 },
          ),
        )) as unknown as typeof fetch;
    const settings = {
      baseUrl: 'https://api.meta.ai/v1',
      apiKey: 'key',
      model: 'muse-spark-1.3',
      reasoningEffort: 'minimal' as const,
      maxCompletionTokens: 300,
    };
    const said = async (chunks: readonly string[]) =>
      (
        await collect(
          new MuseLanguageModel(settings, stream(chunks)).respond(request, new AbortController().signal),
        )
      )
        .map((event) => (event.type === 'text' ? event.delta : ''))
        .join('');
    expect(
      await said(["She offered two times — I'll confirm with Ana.", 'Those might work. Could you hold?']),
    ).toBe('Those might work. Could you hold?');
    expect(await said(['Hola', ', soy', ' Hablo.'])).toBe('Hola, soy Hablo.');
    expect(await said(['Thanks for waiting.'])).toBe('Thanks for waiting.');
    // Glued inside one chunk, as on the call of 2026-12-29.
    expect(await said(["I'll check that detail with Marco.Thank you for your help.", ' Goodbye.'])).toBe(
      'Thank you for your help. Goodbye.',
    );
    expect(await said(['Voy a despedirme', ' y colgar.Gracias a usted.'])).toBe('Gracias a usted.');
    // A first sentence followed by a space, a number or a lower-case word stays.
    expect(await said(['Sure. ', 'Tuesday at 9.30 works.'])).toBe('Sure. Tuesday at 9.30 works.');
    expect(await said(['At 9 a.m. it is.'])).toBe('At 9 a.m. it is.');
  });

  const request: LlmRequest = {
    system: 'be brief',
    messages: [
      { role: 'user', text: 'call the clinic' },
      {
        role: 'assistant',
        text: '',
        toolCalls: [{ id: 't1', name: 'draft_mission', arguments: { goal: 'x' } }],
      },
      { role: 'tool', callId: 't1', name: 'draft_mission', content: 'saved' },
    ],
    tools: [{ name: 'draft_mission', description: 'draft', inputSchema: { type: 'object' } }],
  };

  const sse = (...payloads: unknown[]): string =>
    payloads
      .map((payload) => `data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`)
      .join('');

  it('streams text deltas, then assembled tool calls, and sends a voice-friendly request', async () => {
    let sent: { url: string; init: RequestInit } | null = null;
    const fakeFetch = ((url: string, init: RequestInit) => {
      sent = { url, init };
      return Promise.resolve(
        new Response(
          stream([
            sse(
              { choices: [{ delta: { content: 'One ' } }] },
              { choices: [{ delta: { content: 'moment.' } }] },
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [{ index: 0, id: 'c1', function: { name: 'end_', arguments: '{"rea' } }],
                    },
                  },
                ],
              },
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [{ index: 0, function: { name: 'call', arguments: 'son":"done"}' } }],
                    },
                  },
                ],
              },
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [{ index: 1, function: { name: 'set_language', arguments: 'oops' } }],
                    },
                  },
                ],
              },
              'not json',
              { choices: [] },
              '[DONE]',
            ),
          ]),
          { status: 200 },
        ),
      );
    }) as unknown as typeof fetch;
    const model = new MuseLanguageModel(
      {
        baseUrl: 'https://api.meta.ai/v1/',
        apiKey: 'key',
        model: 'muse-spark-1.3',
        reasoningEffort: 'minimal',
        maxCompletionTokens: 300,
      },
      fakeFetch,
    );
    const events: LlmEvent[] = await collect(model.respond(request, new AbortController().signal));
    expect(events).toEqual([
      // The first sentence is held until it is known not to be a preamble; here the stream ends first.
      { type: 'text', delta: 'One moment.', beforeTools: true },
      { type: 'tool-call', call: { id: 'c1', name: 'end_call', arguments: { reason: 'done' } } },
      { type: 'tool-call', call: { id: 'call-1', name: 'set_language', arguments: {} } },
    ]);
    expect(sent!.url).toBe('https://api.meta.ai/v1/chat/completions');
    const body = JSON.parse(sent!.init.body as string);
    expect(body).toMatchObject({
      model: 'muse-spark-1.3',
      stream: true,
      reasoning_effort: 'minimal',
      max_completion_tokens: 300,
    });
    expect(body.tool_choice).toBeUndefined();
    expect(body.messages).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'call the clinic' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 't1', type: 'function', function: { name: 'draft_mission', arguments: '{"goal":"x"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 't1', content: 'saved' },
    ]);
    expect(body.tools[0].function.name).toBe('draft_mission');
  });

  it('omits tools when there are none and raises provider errors', async () => {
    let body: Record<string, unknown> = {};
    const fakeFetch = ((_url: string, init: RequestInit) => {
      body = JSON.parse(init.body as string) as Record<string, unknown>;
      return Promise.resolve(new Response('rate limited', { status: 429 }));
    }) as unknown as typeof fetch;
    const model = new MuseLanguageModel(
      { baseUrl: 'https://x', apiKey: 'k', model: 'm', reasoningEffort: 'low', maxCompletionTokens: 100 },
      fakeFetch,
    );
    await expect(
      collect(model.respond({ ...request, tools: [] }, new AbortController().signal)),
    ).rejects.toThrow(new MuseError(429, 'rate limited'));
    expect(body['tools']).toBeUndefined();
  });
});

describe('RuleLanguageModel', () => {
  const model = new RuleLanguageModel();
  const reply = (system: string, messages: LlmRequest['messages']) =>
    collect(model.respond({ system, messages, tools: [] }, new AbortController().signal));

  it('asks for what is missing, in the caller language', async () => {
    const events = await reply('the caller is speaking Spanish', [{ role: 'user', text: 'hola' }]);
    expect(events.map((event) => (event.type === 'text' ? event.delta : '')).join('')).toMatch(
      /^¿A quién llamo/u,
    );
  });

  it('drafts from a name and number, confirms on yes, ends on no', async () => {
    const draft = await reply('English', [
      { role: 'user', text: 'Please call Dr. Lee at +1 415 555 0134, they speak Spanish' },
    ]);
    expect(draft[0]).toMatchObject({
      type: 'tool-call',
      call: {
        name: 'draft_mission',
        arguments: { targetName: 'Dr. Lee', targetPhone: '+1 415 555 0134', targetLanguage: 'es-MX' },
      },
    });
    const drafted = {
      role: 'tool' as const,
      callId: 'x',
      name: 'draft_mission',
      content: 'Draft saved.\nCall: Dr. Lee at +1',
    };
    const confirm = await reply('English', [drafted, { role: 'user', text: 'Yes please' }]);
    expect(confirm[0]).toMatchObject({ type: 'tool-call', call: { name: 'confirm_mission' } });
    const confirmed = { role: 'tool' as const, callId: 'y', name: 'confirm_mission', content: 'Confirmed' };
    const end = await reply('English', [drafted, confirmed, { role: 'user', text: "No, that's all" }]);
    expect(end[0]).toMatchObject({ type: 'tool-call', call: { name: 'end_call' } });
  });

  it('reacts to each tool result', async () => {
    const after = async (name: string, content = 'ok') =>
      (await reply('English', [{ role: 'tool', callId: 'c', name, content }]))
        .map((event) => (event.type === 'text' ? event.delta : ''))
        .join('');
    expect(await after('draft_mission', 'Call: Mark at +1')).toBe(
      "Got it. I'll call Mark for you. Shall I make the call?",
    );
    expect(await after('confirm_mission')).toMatch(/^Done/u);
    expect(await after('end_call')).toBe('Goodbye!');
    expect(await after('set_language')).toBe('Okay.');
    expect(await after('draft_mission', 'Error: bad number')).toMatch(/country code/u);
  });

  it('stops streaming when aborted', async () => {
    const slow = new RuleLanguageModel(5);
    const controller = new AbortController();
    const events: LlmEvent[] = [];
    for await (const event of slow.respond(
      { system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] },
      controller.signal,
    )) {
      events.push(event);
      controller.abort();
    }
    expect(events).toHaveLength(1);
  });

  it('leaves no abort listeners behind, one reply after another on the same turn signal', async () => {
    const slow = new RuleLanguageModel(1);
    const controller = new AbortController();
    const events = await collect(
      slow.respond({ system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] }, controller.signal),
    );
    expect(events.length).toBeGreaterThan(3);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});

describe('SqliteMissionRepository', () => {
  it('saves, updates and finds missions', async () => {
    const repository = new SqliteMissionRepository(':memory:');
    const draft = draftMission({
      id: 'ms_1',
      callSid: 'CA1',
      requesterPhone: '+525512345678',
      requesterLanguage: 'es-MX',
      draft: {
        targetName: 'Lee',
        targetPhone: '+14155550134',
        targetLanguage: 'en-US',
        goal: 'Book a visit',
        facts: [],
        limits: [],
      },
      now: new Date('2026-12-10T18:00:00Z'),
    });
    await repository.save(draft);
    await repository.save(confirmMission(draft, new Date('2026-12-10T18:01:00Z')));
    expect(await repository.findById('ms_1')).toMatchObject({ status: 'confirmed' });
    expect(await repository.findByCallSid('CA1')).toMatchObject({ id: 'ms_1' });
    expect(await repository.findByCallSid('CA2')).toBeNull();
    expect(await repository.findById('nope')).toBeNull();
    expect(await repository.recent(5)).toHaveLength(1);
    repository.close();
  });
});

describe('system adapters', () => {
  it('issues single-use tickets bound to one call, carrying their purpose, that expire', () => {
    let now = 1000;
    const store = new MemoryTicketStore(100, () => now);
    const ticket = store.issue('CA1', { kind: 'intake', callerPhone: '+1', language: 'en-US' });
    expect(store.redeem(ticket, 'CA2')).toBeNull();
    const second = store.issue('CA1', { kind: 'mission', missionId: 'ms_1' });
    expect(store.redeem(second, 'CA1')).toEqual({ kind: 'mission', missionId: 'ms_1' });
    expect(store.redeem(second, 'CA1')).toBeNull();
    const late = store.issue('CA1', { kind: 'receptionist' });
    now += 101;
    expect(store.redeem(late, 'CA1')).toBeNull();
    store.issue('CA3', { kind: 'intake', callerPhone: '+1', language: 'en-US' });
    expect(store.redeem('unknown', 'CA3')).toBeNull();
  });

  it('generates prefixed ids and reads the clock', () => {
    expect(randomIds.next('ms')).toMatch(/^ms_[0-9a-f]{20}$/u);
    expect(systemClock.now()).toBeInstanceOf(Date);
    expect(systemClock.monotonicMs()).toBeGreaterThan(0);
  });
});
