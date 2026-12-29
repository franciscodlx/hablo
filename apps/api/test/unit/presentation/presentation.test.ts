import { describe, expect, it } from 'vitest';

import { parseInbound } from '../../../src/presentation/relay/relay-messages.js';
import { isValidTwilioSignature, twilioSignature } from '../../../src/shared/twilio-signature.js';
import { answerTwiml, escapeXml, hangupTwiml, messageTwiml } from '../../../src/presentation/twilio/twiml.js';

describe('Twilio signatures', () => {
  // Worked example from https://www.twilio.com/docs/usage/webhooks/webhooks-security
  const url = 'https://mycompany.com/myapp.php?foo=1&bar=2';
  const params = {
    CallSid: 'CA1234567890ABCDE',
    Caller: '+12349013030',
    Digits: '1234',
    From: '+12349013030',
    To: '+18005551212',
  };

  it("matches Twilio's documented example", () => {
    expect(twilioSignature('12345', url, params)).toBe('0/KCTR6DLpKmkAf8muzZqo1nDgQ=');
  });

  it('validates against any candidate URL, in constant time', () => {
    const signature = twilioSignature('token', 'wss://hablo.example/relay');
    expect(
      isValidTwilioSignature({
        authToken: 'token',
        signature,
        urls: ['https://x', 'wss://hablo.example/relay'],
      }),
    ).toBe(true);
    expect(
      isValidTwilioSignature({ authToken: 'other', signature, urls: ['wss://hablo.example/relay'] }),
    ).toBe(false);
    expect(
      isValidTwilioSignature({ authToken: 'token', signature: 'short', urls: ['wss://hablo.example/relay'] }),
    ).toBe(false);
    expect(isValidTwilioSignature({ authToken: 'token', signature: undefined, urls: ['x'] })).toBe(false);
    expect(isValidTwilioSignature({ authToken: '', signature, urls: ['wss://hablo.example/relay'] })).toBe(
      false,
    );
  });
});

describe('TwiML', () => {
  const settings = {
    relayUrl: 'wss://hablo.example/relay',
    actionUrl: 'https://hablo.example/twilio/voice/ended',
    transcriptionLanguage: 'multi' as const,
    ttsProvider: undefined,
    voice: undefined,
  };

  it('lets nothing cut the greeting when Hablo calls its caller, and only long speech cut a reply (ADR 0026)', () => {
    const plan = { kind: 'connect', ticket: 'abc', language: 'es-MX', greeting: 'Hola Ana' } as const;
    const toCaller = answerTwiml({ ...plan, toCaller: true }, settings);
    expect(toCaller).toContain('welcomeGreetingInterruptible="none"');
    expect(toCaller).toContain('interruptSensitivity="low"');
    const intake = answerTwiml(plan, settings);
    expect(intake).toContain('welcomeGreetingInterruptible="speech"');
    expect(intake).not.toContain('interruptSensitivity');
  });

  it('connects the call to ConversationRelay with every language, keypad and the ticket', () => {
    const xml = answerTwiml(
      { kind: 'connect', ticket: 'abc', language: 'es-MX', greeting: "Hola, soy Hablo & 'tú'" },
      settings,
    );
    expect(xml).toContain('<Connect action="https://hablo.example/twilio/voice/ended">');
    expect(xml).toContain('url="wss://hablo.example/relay"');
    expect(xml).toContain('welcomeGreeting="Hola, soy Hablo &amp; &apos;tú&apos;"');
    expect(xml).toContain('transcriptionLanguage="multi"');
    expect(xml).toContain('dtmfDetection="true"');
    expect(xml).not.toContain('ttsProvider');
    for (const code of ['en-US', 'es-MX', 'pt-BR', 'fr-FR'])
      expect(xml).toContain(`<Language code="${code}"/>`);
    expect(xml).toContain('<Parameter name="ticket" value="abc"/>');
  });

  it('can fix recognition to the greeting language and pick a voice', () => {
    const xml = answerTwiml(
      { kind: 'connect', ticket: 't', language: 'en-US', greeting: 'Hi' },
      { ...settings, transcriptionLanguage: 'fixed', ttsProvider: 'Google', voice: 'en-US-Chirp3-HD-Aoede' },
    );
    expect(xml).toContain('transcriptionLanguage="en-US"');
    expect(xml).toContain('ttsProvider="Google" voice="en-US-Chirp3-HD-Aoede"');
  });

  it('turns calls away with Say + Hangup, and hangs up when the relay ends', () => {
    expect(answerTwiml({ kind: 'busy', language: 'en-US', message: 'Busy <now>' }, settings)).toContain(
      '<Say language="en-US">Busy &lt;now&gt;</Say><Hangup/>',
    );
    expect(hangupTwiml()).toContain('<Hangup/>');
    expect(messageTwiml('Tom & Jerry <3')).toContain('<Message>Tom &amp; Jerry &lt;3</Message>');
    expect(messageTwiml(null)).toContain('<Response/>');
    expect(escapeXml('<a href="x">')).toBe('&lt;a href=&quot;x&quot;&gt;');
  });
});

describe('ConversationRelay messages', () => {
  it('parses the documented inbound messages', () => {
    expect(
      parseInbound(
        JSON.stringify({
          type: 'setup',
          sessionId: 'VX1',
          accountSid: 'AC1',
          callSid: 'CA1',
          from: '+1',
          to: '+2',
          callType: 'PSTN',
          customParameters: { ticket: 't' },
        }),
      ),
    ).toMatchObject({
      ok: true,
      message: { type: 'setup', callSid: 'CA1', customParameters: { ticket: 't' } },
    });
    expect(parseInbound('{"type":"prompt","voicePrompt":"hi","lang":"en-US","last":true}')).toMatchObject({
      ok: true,
      message: { type: 'prompt', voicePrompt: 'hi', last: true },
    });
    expect(
      parseInbound('{"type":"interrupt","utteranceUntilInterrupt":"Life is","durationUntilInterruptMs":460}'),
    ).toMatchObject({
      ok: true,
      message: { type: 'interrupt', utteranceUntilInterrupt: 'Life is' },
    });
    expect(parseInbound('{"type":"dtmf","digit":"1"}')).toMatchObject({ ok: true });
    expect(parseInbound('{"type":"error","description":"bad"}')).toMatchObject({ ok: true });
    expect(parseInbound('{"type":"info","name":"configUpdated","value":{}}')).toMatchObject({ ok: true });
  });

  it('rejects garbage and unknown types with a reason', () => {
    expect(parseInbound('nope')).toEqual({ ok: false, reason: 'not JSON' });
    expect(parseInbound('{"type":"teleport"}')).toEqual({
      ok: false,
      reason: 'unsupported or invalid message (type teleport)',
    });
    expect(parseInbound('[]')).toEqual({
      ok: false,
      reason: 'unsupported or invalid message (type unknown)',
    });
  });
});
