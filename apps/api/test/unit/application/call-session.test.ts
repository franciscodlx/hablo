import { describe, expect, it } from 'vitest';

import { CallSession, type TurnSample } from '../../../src/application/call-session.js';
import { silentLogger } from '../../../src/application/ports.js';
import { type Tool, ToolBox } from '../../../src/application/tools/tool.js';
import { INTERRUPTED_MARKER } from '../../../src/domain/conversation.js';
import { type LanguageCode } from '../../../src/domain/language.js';
import { phrasesFor } from '../../../src/domain/phrases.js';
import { FixedClock, instant, RecordingChannel, ScriptedModel, text, tool } from '../../support/fakes.js';

function session(
  model: ScriptedModel,
  tools: readonly Tool[] = [],
  language: LanguageCode = 'en-US',
  endsOnGoodbye = false,
  holding?: () => Promise<boolean>,
) {
  const channel = new RecordingChannel();
  const samples: TurnSample[] = [];
  const call = new CallSession({
    call: { callSid: 'CA1', callerPhone: '+525512345678', language, greeting: 'Hi, I am Hablo.' },
    model,
    tools: new ToolBox(tools),
    channel,
    clock: new FixedClock(),
    logger: silentLogger,
    systemPrompt: ({ language: current }) => `prompt in ${current}`,
    onTurn: (sample) => samples.push(sample),
    wait: instant,
    endsOnGoodbye,
    ...(holding === undefined ? {} : { holding }),
  });
  return { call, channel, samples };
}

const echoTool = (name: string): Tool => ({
  spec: { name, description: name, inputSchema: { type: 'object' } },
  run: (args) => Promise.resolve({ content: `${name} ok ${JSON.stringify(args)}` }),
});

describe('CallSession', () => {
  it('starts with the greeting already in the transcript', () => {
    const { call } = session(new ScriptedModel([]));
    expect(call.messages).toEqual([{ role: 'assistant', text: 'Hi, I am Hablo.', toolCalls: [] }]);
  });

  it('streams the reply token by token and closes it with last', async () => {
    const { call, channel, samples } = session(
      new ScriptedModel([[text('Sure, '), text('who should I call?')]]),
    );
    await call.onCallerSpeech('I need a call made', 'en-US');
    expect(channel.spoken).toEqual([
      { token: 'Sure, ', last: false, language: 'en-US' },
      { token: 'who should I call?', last: false, language: 'en-US' },
      { token: '', last: true, language: 'en-US' },
    ]);
    expect(call.messages.at(-1)).toEqual({
      role: 'assistant',
      text: 'Sure, who should I call?',
      toolCalls: [],
    });
    expect(samples).toEqual([{ callSid: 'CA1', firstTokenMs: 10, turnMs: 20, toolRounds: 0 }]);
  });

  it('follows the language the caller speaks', async () => {
    const model = new ScriptedModel([[text('Claro.')]]);
    const { call, channel } = session(model);
    await call.onCallerSpeech('Necesito ayuda', 'es-ES');
    expect(call.currentLanguage).toBe('es-MX');
    expect(model.requests[0]?.system).toBe('prompt in es-MX');
    expect(channel.spoken[0]?.language).toBe('es-MX');
  });

  it('does not flip the language on a few misheard words, only on a real sentence (ADR 0026)', async () => {
    const model = new ScriptedModel([[text('Claro.')], [text('¿Hago la llamada?')], [text('Sure.')]]);
    const { call } = session(model, [], 'es-MX');
    await call.onCallerSpeech('Llama a la clínica Sunrise, por favor', 'es-MX');
    await call.onCallerSpeech('2 for 4.', 'en-US'); // "Sí, por favor", misheard
    expect(call.currentLanguage).toBe('es-MX');
    await call.onCallerSpeech('Actually, can we continue in English please', 'en-US');
    expect(call.currentLanguage).toBe('en-US');
  });

  it('never switches on a single misheard first word ("Close." for "Hola", ADR 0026)', async () => {
    const { call } = session(new ScriptedModel([[text('¿A quién llamo?')]]), [], 'es-MX');
    await call.onCallerSpeech('Close.', 'en-US');
    expect(call.currentLanguage).toBe('es-MX');
  });

  it('while holding for the caller, never asks the model: a fixed line now and then, then back to work (ADR 0026)', async () => {
    let waiting = true;
    const model = new ScriptedModel([[text('Thanks for waiting. She would like Tuesday at nine.')]]);
    const { call, channel } = session(model, [], 'en-US', false, () => Promise.resolve(waiting));
    await call.onCallerSpeech('Sure, I will hold.');
    await call.onCallerSpeech('Still there?');
    await call.onCallerSpeech('No problem, take your time.');
    expect(model.requests).toHaveLength(0);
    // One "still checking" line, not one per remark (the clock moves 10 ms per read in this test).
    expect(channel.replies).toEqual([phrasesFor('en-US').stillChecking]);
    waiting = false;
    await call.onNote('Ana answered your question "Which time?": Tuesday at nine');
    expect(model.requests).toHaveLength(1);
    expect(channel.replies.at(-1)).toBe('Thanks for waiting. She would like Tuesday at nine.');
    // The model still sees what the other side said while it held.
    expect(JSON.stringify(model.requests[0]?.messages)).toContain('No problem, take your time.');
  });

  it('on the clinic leg, never speaks words written next to a silent tool, and speaks the rest whole (ADR 0026)', async () => {
    const channel = new RecordingChannel();
    const silent = (name: string): Tool => ({
      spec: { name, description: name, inputSchema: { type: 'object' } },
      run: () => Promise.resolve({ content: 'ok', effects: { quiet: true } }),
    });
    const call = new CallSession({
      call: { callSid: 'CA1', callerPhone: '+1', language: 'en-US', greeting: 'Hello.' },
      model: new ScriptedModel([
        [text('Pressed 1; waiting for the next menu.'), tool('press_keys', { digits: '1' })],
        [],
        [text('I am calling to book a check-up '), text('for Ana Ruiz.')],
      ]),
      tools: new ToolBox([silent('press_keys')]),
      channel,
      clock: new FixedClock(),
      logger: silentLogger,
      systemPrompt: () => 'p',
      wait: instant,
      silentTools: ['press_keys', 'wait_silently'],
    });
    await call.onCallerSpeech('For appointments, press 1.');
    await call.onCallerSpeech('Sunrise Clinic, Maya speaking.');
    expect(channel.replies).toEqual(['', 'I am calling to book a check-up for Ana Ruiz.']);
    expect(JSON.stringify(call.messages)).not.toContain('waiting for the next menu');
  });

  it('picks a quiet line back up when both sides wait, at most twice (ADR 0026)', async () => {
    const channel = new RecordingChannel();
    const model = new ScriptedModel([[text('Ok?')], [text('Hi?')]]);
    const call = new CallSession({
      call: { callSid: 'CA1', callerPhone: '+1', language: 'en-US', greeting: 'Hello.' },
      model,
      tools: new ToolBox([]),
      channel,
      clock: new FixedClock(),
      logger: silentLogger,
      systemPrompt: () => 'p',
      wait: instant,
      quietNudgeMs: 20,
    });
    await call.onCallerSpeech('Okay.');
    // Each nudge waits 20 ms plus the time "Ok?" takes to be heard (~0.2 s).
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(model.requests).toHaveLength(3);
    expect(JSON.stringify(model.requests[1]?.messages)).toContain('Nobody has spoken for a few seconds');
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(model.requests).toHaveLength(3); // two nudges, then it stops
    await call.close();
  });

  it('goes on by itself once its greeting was heard, unless the caller spoke first (ADR 0026)', async () => {
    const session = (model: ScriptedModel) =>
      new CallSession({
        // "Hi." takes ~0.2 s to be heard, then 20 ms more.
        call: { callSid: 'CA1', callerPhone: '+1', language: 'es-MX', greeting: 'Hi.', greetingBy: 'relay' },
        model,
        tools: new ToolBox([]),
        channel: new RecordingChannel(),
        clock: new FixedClock(),
        logger: silentLogger,
        systemPrompt: () => 'p',
        wait: instant,
        quietNudgeMs: 5000,
        afterGreetingMs: 20,
        quietNote: 'Ask your question now.',
      });
    const silent = new ScriptedModel([[text('¿Las nueve o las once y media?')]]);
    const quiet = session(silent);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(silent.requests).toHaveLength(1);
    expect(JSON.stringify(silent.requests[0]?.messages)).toContain('Ask your question now.');
    await quiet.close();

    const spoken = new ScriptedModel([[text('Hola. ¿Las nueve o las once y media?')]]);
    const answered = session(spoken);
    await answered.onCallerSpeech('¿Bueno?');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(spoken.requests).toHaveLength(1);
    expect(JSON.stringify(spoken.requests[0]?.messages)).not.toContain('Ask your question now.');
    await answered.close();
  });

  it('does not speak a Muse preamble sent before a listed tool, and speaks it before others (ADR 0026)', async () => {
    const preamble = (delta: string) => ({ type: 'text' as const, delta, beforeTools: true as const });
    const draft: Tool = {
      spec: { name: 'draft_mission', description: '', inputSchema: { type: 'object' } },
      run: () => Promise.resolve({ content: 'drafted' }),
    };
    const lookup: Tool = {
      spec: { name: 'lookup', description: '', inputSchema: { type: 'object' } },
      run: () => Promise.resolve({ content: 'found' }),
    };
    const channel = new RecordingChannel();
    const call = new CallSession({
      call: { callSid: 'CA1', callerPhone: '+1', language: 'es-MX', greeting: 'Hola.' },
      model: new ScriptedModel([
        [preamble('Voy a preparar el resumen de tu llamada.'), tool('draft_mission', {})],
        [text('Llamaré a la clínica Sunrise. ¿Hago la llamada?')],
        [preamble('Un momento, lo busco.'), tool('lookup', {}, 'c2')],
        [text('Listo.')],
      ]),
      tools: new ToolBox([draft, lookup]),
      channel,
      clock: new FixedClock(),
      logger: silentLogger,
      systemPrompt: () => 'p',
      wait: instant,
      preambleTools: ['draft_mission', 'confirm_mission'],
    });
    await call.onCallerSpeech('Llama a la clínica Sunrise', 'es-MX');
    await call.onCallerSpeech('¿Y el teléfono?', 'es-MX');
    expect(channel.replies).toEqual([
      'Llamaré a la clínica Sunrise. ¿Hago la llamada?',
      'Un momento, lo busco.Listo.',
    ]);
  });

  it('ignores empty utterances and unknown languages', async () => {
    const model = new ScriptedModel([[text('Okay.')]]);
    const { call, channel } = session(model);
    await call.onCallerSpeech('   ');
    expect(channel.spoken).toHaveLength(0);
    await call.onCallerSpeech('hello', 'ja-JP');
    expect(call.currentLanguage).toBe('en-US');
  });

  it('runs tools between model rounds and feeds back their results', async () => {
    const model = new ScriptedModel([
      [text('One moment. '), tool('lookup', { q: 'clinic' })],
      [text('Found it.')],
    ]);
    const { call, channel } = session(model, [echoTool('lookup')]);
    await call.onCallerSpeech('find the clinic');
    expect(channel.replies).toEqual(['One moment. Found it.']);
    expect(call.messages.slice(-3)).toEqual([
      {
        role: 'assistant',
        text: 'One moment. ',
        toolCalls: [{ id: 'call-lookup', name: 'lookup', arguments: { q: 'clinic' } }],
      },
      { role: 'tool', callId: 'call-lookup', name: 'lookup', content: 'lookup ok {"q":"clinic"}' },
      { role: 'assistant', text: 'Found it.', toolCalls: [] },
    ]);
    expect(model.requests[1]?.tools).toEqual([
      { name: 'lookup', description: 'lookup', inputSchema: { type: 'object' } },
    ]);
  });

  it('turns unknown tools into a recoverable result', async () => {
    const model = new ScriptedModel([[tool('nope')], [text('Let me try again.')]]);
    const { call } = session(model);
    await call.onCallerSpeech('go');
    expect(call.messages).toContainEqual({
      role: 'tool',
      callId: 'call-nope',
      name: 'nope',
      content: 'Error: there is no tool named nope.',
    });
  });

  it('applies tool effects: language switch and hang-up after the goodbye', async () => {
    const switcher: Tool = {
      spec: { name: 'set_language', description: '', inputSchema: {} },
      run: () => Promise.resolve({ content: 'ok', effects: { switchLanguage: 'fr-FR' } }),
    };
    const ender: Tool = {
      spec: { name: 'end_call', description: '', inputSchema: {} },
      run: () => Promise.resolve({ content: 'ok', effects: { endCall: 'completed' } }),
    };
    const model = new ScriptedModel([[tool('set_language')], [text('Au revoir.'), tool('end_call')], []]);
    const { call, channel } = session(model, [switcher, ender]);
    await call.onCallerSpeech('Parlez français et au revoir');
    expect(channel.languages).toEqual(['fr-FR']);
    expect(channel.spoken.at(-1)).toEqual({ token: '', last: true, language: 'fr-FR' });
    expect(channel.ends).toEqual([{ reason: 'completed' }]);
    expect(call.isEnded).toBe(true);
    await call.onCallerSpeech('still there?');
    expect(model.requests).toHaveLength(3);
  });

  it('stops after the maximum tool rounds and still answers', async () => {
    const loop = Array.from({ length: 4 }, (_, i) => [tool('lookup', {}, `c${i}`)]);
    const { call, channel } = session(new ScriptedModel(loop), [echoTool('lookup')]);
    await call.onCallerSpeech('loop forever');
    expect(channel.replies).toEqual([phrasesFor('en-US').didNotCatch]);
  });

  it('apologizes out loud when the model fails', async () => {
    const { call, channel } = session(new ScriptedModel([[text('Let me '), 'fail']]));
    await call.onCallerSpeech('hello');
    expect(channel.replies).toEqual([`Let me ${phrasesFor('en-US').technicalProblem}`]);
    expect(call.messages.at(-1)).toMatchObject({
      role: 'assistant',
      text: phrasesFor('en-US').technicalProblem,
    });
  });

  it('after two model failures in a row, says Hablo is unavailable and hangs up', async () => {
    const { call, channel } = session(new ScriptedModel([['fail'], [text('Sure.')], ['fail'], ['fail']]));
    await call.onCallerSpeech('hello');
    await call.onCallerSpeech('hello again'); // a good turn resets the count
    await call.onCallerSpeech('are you there?');
    expect(channel.ends).toEqual([]);
    await call.onCallerSpeech('hello?');
    expect(channel.replies).toEqual([
      phrasesFor('en-US').technicalProblem,
      'Sure.',
      phrasesFor('en-US').technicalProblem,
      phrasesFor('en-US').unavailable,
    ]);
    expect(channel.ends).toEqual([{ reason: 'model-unavailable' }]);
  });

  it('hangs up after a goodbye on legs with the caller, even if the model forgot end_call', async () => {
    const goodbye = () => new ScriptedModel([[text('Gracias, Amado. '), text('Adiós.')]]);
    const withCaller = session(goodbye(), [], 'es-MX', true);
    await withCaller.call.onCallerSpeech('Es todo.', 'es-MX');
    expect(withCaller.channel.ends).toEqual([{ reason: 'goodbye' }]);

    const withClinic = session(goodbye(), [], 'es-MX', false);
    await withClinic.call.onCallerSpeech('Es todo.', 'es-MX');
    expect(withClinic.channel.ends).toEqual([]);

    const question = session(
      new ScriptedModel([[text('¿Algo más antes de decir adiós?')]]),
      [],
      'es-MX',
      true,
    );
    await question.call.onCallerSpeech('Hmm.', 'es-MX');
    expect(question.channel.ends).toEqual([]);
  });

  it('on barge-in aborts the reply and keeps only what the caller heard', async () => {
    const model = new ScriptedModel([
      [text('Your appointment is on Tuesday '), 'wait', text('at four.')],
      [text('Sure.')],
    ]);
    const { call, channel, samples } = session(model);
    const turn = call.onCallerSpeech('When is it?');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await call.onInterrupt('Your appointment');
    await turn;
    expect(call.messages.at(-1)).toEqual({
      role: 'assistant',
      text: `Your appointment ${INTERRUPTED_MARKER}`,
      toolCalls: [],
      interrupted: true,
    });
    expect(channel.spoken.some((piece) => piece.token === 'at four.')).toBe(false);
    expect(samples).toHaveLength(0);
    await call.onCallerSpeech('Wait, which day?');
    expect(model.requests[1]?.messages.at(-2)).toMatchObject({ interrupted: true });
  });

  it('cuts a finished reply that was still being spoken', async () => {
    const { call } = session(new ScriptedModel([[text('Book it for Monday morning please.')]]));
    await call.onCallerSpeech('ok');
    await call.onInterrupt('Book it for');
    expect(call.messages.at(-1)).toMatchObject({ text: `Book it for ${INTERRUPTED_MARKER}` });
  });

  it('a new utterance aborts the reply in progress; piled-up utterances get one answer', async () => {
    const model = new ScriptedModel([[text('Let me think '), 'wait'], [text('Got both.')]]);
    const { call, channel } = session(model);
    const first = call.onCallerSpeech('Call the clinic');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = call.onCallerSpeech('the one on Main Street');
    const third = call.onCallerSpeech('tomorrow morning');
    await Promise.all([first, second, third]);
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.messages.slice(-3)).toEqual([
      { role: 'assistant', text: 'Let me think ', toolCalls: [] },
      { role: 'user', text: 'the one on Main Street' },
      { role: 'user', text: 'tomorrow morning' },
    ]);
    expect(channel.replies.at(-1)).toBe('Got both.');
  });

  it('collects keypad digits until # and passes them as typed input', async () => {
    const model = new ScriptedModel([[text('Thanks.')]]);
    const { call } = session(model);
    for (const digit of '+1415') await call.onDigit(digit);
    await call.onDigit('#');
    expect(call.messages.at(-2)).toEqual({ role: 'user', text: '(typed on the keypad) 1415' });
    await call.onDigit('#');
    expect(model.requests).toHaveLength(1);
  });

  it('says goodbye and hangs up when the call time is up', async () => {
    const model = new ScriptedModel([[text('Thinking '), 'wait']]);
    const { call, channel } = session(model, [], 'es-MX');
    const turn = call.onCallerSpeech('hola');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await call.expire();
    await turn;
    expect(channel.replies.at(-1)).toBe(phrasesFor('es-MX').timeUp);
    expect(channel.ends).toEqual([{ reason: 'time-limit' }]);
    await call.expire();
    expect(channel.ends).toHaveLength(1);
  });

  it('stops everything when the caller hangs up', async () => {
    const model = new ScriptedModel([[text('Hold on '), 'wait', text('never')]]);
    const { call, channel } = session(model);
    const turn = call.onCallerSpeech('hello');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await call.close();
    await turn;
    expect(call.isEnded).toBe(true);
    expect(channel.spoken.map((piece) => piece.token)).toEqual(['Hold on ', '']);
  });
});
