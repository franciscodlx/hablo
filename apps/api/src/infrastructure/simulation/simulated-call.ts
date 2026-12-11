import { randomBytes } from 'node:crypto';

import WebSocket from 'ws';

import { twilioSignature } from '../../src/presentation/twilio/signature.js';

/**
 * Plays Twilio's part of a phone call, in text (ADR 0008): it requests the voice webhook signed like
 * Twilio, reads the TwiML, opens the ConversationRelay socket with a signed handshake and sends the
 * `setup`, `prompt`, `interrupt` and `dtmf` messages a real call would. No Twilio account, no minutes.
 */

export interface DialOptions {
  /** Where the server listens (http://localhost:7310). */
  readonly serverUrl: string;
  /** The PUBLIC_BASE_URL the server signs against (often the same). */
  readonly publicBaseUrl?: string;
  /** Signs the requests like Twilio. Omit only when the server runs with TWILIO_SIGNATURE=off. */
  readonly authToken?: string;
  readonly from: string;
  readonly to?: string;
  readonly onToken?: (token: string) => void;
}

export interface Reply {
  readonly text: string;
  readonly language: string | undefined;
  /** Time from sending the prompt to the first token, as the caller would wait. */
  readonly firstTokenMs: number | null;
}

export interface Twiml {
  readonly relayUrl: string;
  readonly ticket: string;
  readonly greeting: string;
  readonly language: string;
}

type Waiter = (reply: Reply) => void;

export class SimulatedCall {
  readonly callSid = `CA${randomBytes(16).toString('hex')}`;
  ended: Readonly<Record<string, unknown>> | null = null;
  readonly languageSwitches: string[] = [];
  readonly received: Record<string, unknown>[] = [];

  private socket: WebSocket | null = null;
  private tokens = '';
  private language: string | undefined;
  private promptSentAt = 0;
  private firstTokenAt: number | null = null;
  private waiters: Waiter[] = [];
  private closedResolve: (() => void) | null = null;
  readonly closed: Promise<void>;

  private constructor(private readonly options: DialOptions) {
    this.closed = new Promise((resolve) => {
      this.closedResolve = resolve;
    });
  }

  /** Dials the server and returns once the relay session is set up. `greeting` is what the caller hears. */
  static async dial(options: DialOptions): Promise<{ call: SimulatedCall; twiml: Twiml }> {
    const call = new SimulatedCall(options);
    const twiml = await call.requestTwiml();
    await call.connect(twiml);
    return { call, twiml };
  }

  /** The caller says something; resolves with Hablo's complete reply (until `last: true`). */
  say(text: string, lang?: string): Promise<Reply> {
    const reply = this.nextReply();
    this.promptSentAt = performance.now();
    this.send({ type: 'prompt', voicePrompt: text, last: true, ...(lang === undefined ? {} : { lang }) });
    return reply;
  }

  /** The caller speaks over Hablo after hearing `heard`. */
  interrupt(heard: string, durationUntilInterruptMs = 800): void {
    this.send({ type: 'interrupt', utteranceUntilInterrupt: heard, durationUntilInterruptMs });
  }

  /** Keypad digits, one `dtmf` message each. Resolves with the reply if the sequence ends with `#`. */
  press(digits: string): Promise<Reply> | undefined {
    const reply = digits.endsWith('#') ? this.nextReply() : undefined;
    this.promptSentAt = performance.now();
    for (const digit of digits) this.send({ type: 'dtmf', digit });
    return reply;
  }

  /** Waits for the next complete reply without saying anything (e.g. a time-limit goodbye). */
  nextReply(): Promise<Reply> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Resolves with the `end` handoff data once Hablo hangs up, or `null` after `timeoutMs`. */
  async whenEnded(timeoutMs = 8000): Promise<Readonly<Record<string, unknown>> | null> {
    const deadline = performance.now() + timeoutMs;
    while (this.ended === null && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return this.ended;
  }

  hangUp(): Promise<void> {
    this.socket?.close(1000, 'caller hung up');
    return this.closed;
  }

  private async requestTwiml(): Promise<Twiml> {
    const params: Record<string, string> = {
      AccountSid: 'ACsimulator',
      CallSid: this.callSid,
      From: this.options.from,
      To: this.options.to ?? '+15550001111',
      CallStatus: 'ringing',
      Direction: 'inbound',
    };
    const publicUrl = `${this.options.publicBaseUrl ?? this.options.serverUrl}/twilio/voice`;
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (this.options.authToken !== undefined)
      headers['X-Twilio-Signature'] = twilioSignature(this.options.authToken, publicUrl, params);
    const response = await fetch(`${this.options.serverUrl}/twilio/voice`, {
      method: 'POST',
      headers,
      body: new URLSearchParams(params).toString(),
    });
    const xml = await response.text();
    if (!response.ok) throw new Error(`voice webhook answered ${response.status}: ${xml}`);
    const relayUrl = attribute(xml, 'ConversationRelay', 'url');
    if (relayUrl === null) throw new Error(`the call was not connected: ${xml}`);
    return {
      relayUrl,
      ticket: /<Parameter name="ticket" value="([^"]+)"/u.exec(xml)?.[1] ?? '',
      greeting: unescape(attribute(xml, 'ConversationRelay', 'welcomeGreeting') ?? ''),
      language: attribute(xml, 'ConversationRelay', 'language') ?? 'en-US',
    };
  }

  private connect(twiml: Twiml): Promise<void> {
    // Twilio connects to the public URL; locally we reach the same path on the server directly.
    const target = `${this.options.serverUrl.replace(/^http/u, 'ws')}${new URL(twiml.relayUrl).pathname}`;
    const headers: Record<string, string> = {};
    if (this.options.authToken !== undefined)
      headers['X-Twilio-Signature'] = twilioSignature(this.options.authToken, twiml.relayUrl);
    const socket = new WebSocket(target, { headers });
    this.socket = socket;
    socket.on('message', (data: Buffer) => {
      this.receive(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    socket.on('close', () => this.closedResolve?.());
    return new Promise((resolve, reject) => {
      socket.once('open', () => {
        this.send({
          type: 'setup',
          sessionId: `VX${randomBytes(16).toString('hex')}`,
          accountSid: 'ACsimulator',
          callSid: this.callSid,
          from: this.options.from,
          to: this.options.to ?? '+15550001111',
          direction: 'inbound',
          callType: 'PSTN',
          customParameters: { ticket: twiml.ticket },
        });
        resolve();
      });
      socket.once('unexpected-response', (_req, res) => {
        reject(new Error(`relay handshake rejected: ${res.statusCode ?? 0}`));
      });
      socket.once('error', reject);
    });
  }

  private receive(message: Record<string, unknown>): void {
    this.received.push(message);
    switch (message['type']) {
      case 'text': {
        const token = typeof message['token'] === 'string' ? message['token'] : '';
        if (token !== '') {
          this.firstTokenAt ??= performance.now();
          this.tokens += token;
          this.language ??= typeof message['lang'] === 'string' ? message['lang'] : undefined;
          this.options.onToken?.(token);
        }
        if (message['last'] === true) this.flush();
        return;
      }
      case 'language':
        if (typeof message['ttsLanguage'] === 'string') this.languageSwitches.push(message['ttsLanguage']);
        return;
      case 'end': {
        const handoff = message['handoffData'];
        this.ended = JSON.parse(typeof handoff === 'string' ? handoff : '{}') as Record<string, unknown>;
        return;
      }
      default:
        return;
    }
  }

  private flush(): void {
    const reply: Reply = {
      text: this.tokens,
      language: this.language,
      firstTokenMs: this.firstTokenAt === null ? null : Math.round(this.firstTokenAt - this.promptSentAt),
    };
    this.tokens = '';
    this.language = undefined;
    this.firstTokenAt = null;
    this.waiters.shift()?.(reply);
  }

  private send(message: Record<string, unknown>): void {
    this.socket?.send(JSON.stringify(message));
  }
}

function attribute(xml: string, element: string, name: string): string | null {
  const tag = new RegExp(`<${element}\\b[^>]*>`, 'u').exec(xml)?.[0];
  if (tag === undefined) return null;
  return new RegExp(`\\s${name}="([^"]*)"`, 'u').exec(tag)?.[1] ?? null;
}

function unescape(value: string): string {
  return value
    .replaceAll('&apos;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&');
}
