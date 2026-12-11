import { randomBytes } from 'node:crypto';

import WebSocket from 'ws';

import { twilioSignature } from '../../shared/twilio-signature.js';

/**
 * Plays Twilio's part of one phone call, in text (ADR 0008): it requests the voice webhook signed like
 * Twilio, reads the TwiML, opens the ConversationRelay socket with a signed handshake and sends the
 * `setup`, `prompt`, `interrupt` and `dtmf` messages a real call would. No Twilio account, no minutes.
 * Works for calls into Hablo (`dial`) and for Hablo's outbound calls being answered (`answer`).
 */

export interface SimulatorEndpoint {
  /** Where the server listens (http://127.0.0.1:7310). */
  readonly serverUrl: string;
  /** The PUBLIC_BASE_URL the server signs against (often the same as `serverUrl`). */
  readonly publicBaseUrl?: string;
  /** Signs the requests like Twilio. Omit only when the server runs with TWILIO_SIGNATURE=off. */
  readonly authToken?: string;
  readonly onToken?: (token: string) => void;
}

export interface DialOptions extends SimulatorEndpoint {
  readonly from: string;
  readonly to?: string;
  /** Extra webhook parameters, like the custom `lang` a browser call sends. */
  readonly params?: Readonly<Record<string, string>>;
}

export interface AnswerOptions extends SimulatorEndpoint {
  /** The public `Url` Hablo gave Twilio when it created the outbound call. */
  readonly answerUrl: string;
  readonly callSid: string;
  readonly from: string;
  readonly to: string;
  /** What answering machine detection reports (`human`, `machine_start`…). */
  readonly answeredBy?: string;
}

export interface Reply {
  readonly text: string;
  readonly language: string | undefined;
  /** Time from sending the prompt to the first token, as the caller would wait. */
  readonly firstTokenMs: number | null;
  /** No complete reply came: the call ended, or Hablo stayed silent until the timeout. */
  readonly silent: boolean;
}

export interface Twiml {
  readonly relayUrl: string;
  readonly ticket: string;
  /** `welcomeGreeting`, or '' when Hablo waits for the other side to speak first. */
  readonly greeting: string;
  readonly language: string;
}

type Waiter = (reply: Reply) => void;

const DEFAULT_REPLY_TIMEOUT_MS = 30_000;

export class SimulatedCall {
  ended: Readonly<Record<string, unknown>> | null = null;
  readonly languageSwitches: string[] = [];
  readonly received: Record<string, unknown>[] = [];
  readonly closed: Promise<void>;

  private socket: WebSocket | null = null;
  private digits = '';
  private tokens = '';
  private language: string | undefined;
  private promptSentAt = 0;
  private firstTokenAt: number | null = null;
  private waiters: Waiter[] = [];
  private closedResolve: (() => void) | null = null;

  private constructor(
    readonly callSid: string,
    private readonly endpoint: SimulatorEndpoint,
  ) {
    this.closed = new Promise((resolve) => {
      this.closedResolve = resolve;
    });
  }

  /** Someone dials Hablo. Returns once the relay session is set up; `greeting` is what they hear first. */
  static async dial(options: DialOptions): Promise<{ call: SimulatedCall; twiml: Twiml }> {
    const call = new SimulatedCall(`CA${randomBytes(16).toString('hex')}`, options);
    const params = {
      AccountSid: 'ACsimulator',
      CallSid: call.callSid,
      From: options.from,
      To: options.to ?? '+15550001111',
      CallStatus: 'ringing',
      Direction: 'inbound',
      ...options.params,
    };
    const xml = await call.post(`${options.publicBaseUrl ?? options.serverUrl}/twilio/voice`, params);
    const twiml = parseTwiml(xml);
    if (twiml === null) throw new Error(`the call was not connected: ${xml}`);
    await call.connect(twiml, options.from, options.to ?? '+15550001111', 'inbound');
    return { call, twiml };
  }

  /**
   * The target of an outbound call picks up. Returns `twiml: null` when Hablo hangs up instead of
   * connecting (machine detected, inactive mission…).
   */
  static async answer(options: AnswerOptions): Promise<{ call: SimulatedCall; twiml: Twiml | null }> {
    const call = new SimulatedCall(options.callSid, options);
    const params = {
      AccountSid: 'ACsimulator',
      CallSid: options.callSid,
      From: options.from,
      To: options.to,
      CallStatus: 'in-progress',
      Direction: 'outbound-api',
      AnsweredBy: options.answeredBy ?? 'human',
    };
    const twiml = parseTwiml(await call.post(options.answerUrl, params));
    if (twiml !== null) await call.connect(twiml, options.from, options.to, 'outbound-api');
    return { call, twiml };
  }

  /** The other side says something; resolves with Hablo's complete reply (until `last: true`). */
  say(text: string, lang?: string, timeoutMs = DEFAULT_REPLY_TIMEOUT_MS): Promise<Reply> {
    const reply = this.nextReply(timeoutMs);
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
    const reply = digits.endsWith('#') ? this.nextReply(DEFAULT_REPLY_TIMEOUT_MS) : undefined;
    this.promptSentAt = performance.now();
    for (const digit of digits) this.send({ type: 'dtmf', digit });
    return reply;
  }

  /** Waits for the next complete reply. Resolves `silent` if the call ends or nothing comes in time. */
  nextReply(timeoutMs = DEFAULT_REPLY_TIMEOUT_MS): Promise<Reply> {
    return new Promise((resolve) => {
      let settled = false;
      const waiter: Waiter = (reply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(reply);
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((other) => other !== waiter);
        waiter(silence());
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  /** Resolves with the `end` handoff data once Hablo hangs up, or `null` after `timeoutMs`. */
  async whenEnded(timeoutMs = 8000): Promise<Readonly<Record<string, unknown>> | null> {
    const deadline = performance.now() + timeoutMs;
    while (this.ended === null && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return this.ended;
  }

  /** Keys Hablo pressed (`sendDigits`) since the last call; empties the buffer. */
  takeDigits(): string {
    const digits = this.digits;
    this.digits = '';
    return digits;
  }

  hangUp(): Promise<void> {
    if (this.socket === null) return Promise.resolve();
    this.socket.close(1000, 'hung up');
    return this.closed;
  }

  private post(publicUrl: string, params: Record<string, string>): Promise<string> {
    return postTwilioForm(this.endpoint, publicUrl, params);
  }

  private connect(twiml: Twiml, from: string, to: string, direction: string): Promise<void> {
    const target = `${this.endpoint.serverUrl.replace(/^http/u, 'ws')}${new URL(twiml.relayUrl).pathname}`;
    const headers: Record<string, string> = {};
    if (this.endpoint.authToken !== undefined)
      headers['X-Twilio-Signature'] = twilioSignature(this.endpoint.authToken, twiml.relayUrl);
    const socket = new WebSocket(target, { headers });
    this.socket = socket;
    socket.on('message', (data: Buffer) => {
      this.receive(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    socket.on('close', () => {
      for (const waiter of this.waiters.splice(0)) waiter(silence());
      this.closedResolve?.();
    });
    return new Promise((resolve, reject) => {
      socket.once('open', () => {
        this.send({
          type: 'setup',
          sessionId: `VX${randomBytes(16).toString('hex')}`,
          accountSid: 'ACsimulator',
          callSid: this.callSid,
          from,
          to,
          direction,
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
          this.endpoint.onToken?.(token);
        }
        if (message['last'] === true) this.flush();
        return;
      }
      case 'sendDigits':
        if (typeof message['digits'] === 'string') this.digits += message['digits'];
        return;
      case 'language':
        if (typeof message['ttsLanguage'] === 'string') this.languageSwitches.push(message['ttsLanguage']);
        return;
      case 'end': {
        const handoff = message['handoffData'];
        this.ended = JSON.parse(typeof handoff === 'string' ? handoff : '{}') as Record<string, unknown>;
        for (const waiter of this.waiters.splice(0)) waiter(silence());
        // Like Twilio: `end` closes the ConversationRelay session.
        this.socket?.close(1000, 'session ended');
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
      silent: false,
    };
    this.tokens = '';
    this.language = undefined;
    this.firstTokenAt = null;
    this.waiters.shift()?.(reply);
  }

  private send(message: Record<string, unknown>): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }
}

/**
 * POSTs a form to the server exactly as Twilio would to `publicUrl`: same path and query, signed with
 * the auth token over the public URL. Returns the response body (TwiML).
 */
/**
 * Texts Hablo's number as Twilio Messaging would (ADR 0023): a signed incoming-SMS webhook. Returns the
 * reply Hablo sends back (`<Message>`), or `null` for none.
 */
export async function textHablo(
  endpoint: SimulatorEndpoint,
  message: { readonly from: string; readonly body: string; readonly to?: string },
): Promise<string | null> {
  const xml = await postTwilioForm(endpoint, `${endpoint.publicBaseUrl ?? endpoint.serverUrl}/twilio/sms`, {
    AccountSid: 'ACsimulator',
    MessageSid: `SM${randomBytes(16).toString('hex')}`,
    From: message.from,
    To: message.to ?? '+15550001111',
    Body: message.body,
  });
  const reply = /<Message>([\s\S]*?)<\/Message>/u.exec(xml)?.[1];
  return reply === undefined ? null : unescapeXml(reply);
}

export async function postTwilioForm(
  endpoint: SimulatorEndpoint,
  publicUrl: string,
  params: Readonly<Record<string, string>>,
): Promise<string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (endpoint.authToken !== undefined)
    headers['X-Twilio-Signature'] = twilioSignature(endpoint.authToken, publicUrl, params);
  const target = new URL(publicUrl);
  const response = await fetch(`${endpoint.serverUrl}${target.pathname}${target.search}`, {
    method: 'POST',
    headers,
    body: new URLSearchParams(params).toString(),
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`webhook ${target.pathname} answered ${response.status}: ${body}`);
  return body;
}

function silence(): Reply {
  return { text: '', language: undefined, firstTokenMs: null, silent: true };
}

/** Reads the ConversationRelay connection out of TwiML, or `null` if the call is not connected. */
export function parseTwiml(xml: string): Twiml | null {
  const relayUrl = attribute(xml, 'ConversationRelay', 'url');
  if (relayUrl === null) return null;
  return {
    relayUrl,
    ticket: /<Parameter name="ticket" value="([^"]+)"/u.exec(xml)?.[1] ?? '',
    greeting: unescapeXml(attribute(xml, 'ConversationRelay', 'welcomeGreeting') ?? ''),
    language: attribute(xml, 'ConversationRelay', 'language') ?? 'en-US',
  };
}

function attribute(xml: string, element: string, name: string): string | null {
  const tag = new RegExp(`<${element}\\b[^>]*>`, 'u').exec(xml)?.[0];
  if (tag === undefined) return null;
  return new RegExp(`\\s${name}="([^"]*)"`, 'u').exec(tag)?.[1] ?? null;
}

function unescapeXml(value: string): string {
  return value
    .replaceAll('&apos;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&');
}
