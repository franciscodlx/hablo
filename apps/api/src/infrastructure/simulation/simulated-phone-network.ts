import { randomBytes } from 'node:crypto';

import { type CallSession } from '../../application/call-session.js';
import {
  type CallChannel,
  type Logger,
  type Messenger,
  type OutboundCaller,
  type PlaceCallRequest,
} from '../../application/ports.js';
import { type LanguageCode } from '../../domain/language.js';
import { postTwilioForm, type Reply, SimulatedCall, type SimulatorEndpoint } from './simulated-call.js';

/** How a simulated callee answers: a person, an answering machine, or nobody. */
export type AnswerScenario = 'human' | 'machine' | 'no-answer' | 'busy';

/** One exchange of a simulated call, for transcripts in the demo and the tests. */
export interface TranscriptLine {
  readonly speaker: 'hablo' | 'callee';
  readonly text: string;
}

export interface SimulatedSms {
  readonly to: string;
  readonly from: string;
  readonly body: string;
}

export interface SimulatedNetworkOptions extends SimulatorEndpoint {
  /**
   * Builds the in-process callee of a call: the demo receptionist for mission calls, the simulated
   * caller for consults and callbacks.
   */
  readonly openCallee: (channel: CallChannel, request: PlaceCallRequest) => Promise<CallSession>;
  readonly logger: Logger;
  readonly scenario?: (request: PlaceCallRequest) => AnswerScenario;
  readonly ringMs?: number;
  readonly maxTurns?: number;
  /** How long the callee waits while Hablo is silent (on hold, consulting the caller). */
  readonly holdMs?: number;
  readonly onLine?: (request: PlaceCallRequest, line: TranscriptLine) => void;
  readonly onSms?: (sms: SimulatedSms) => void;
  /**
   * Lets someone else take an answered call, instead of the in-process callee: a browser user on a text
   * call answers their own consult and callback (ADR 0015). Return `null` to decline.
   */
  readonly takeOver?: (request: PlaceCallRequest, call: SimulatedCall) => Promise<void> | null;
}

/** Collects what the in-process callee says, reply by reply. */
class CalleeChannel implements CallChannel {
  private text = '';
  private resolveReply: ((text: string) => void) | null = null;
  private hungUp = false;

  /** A method, not a field: it flips while the callee speaks (TypeScript would narrow a field). */
  hasEnded(): boolean {
    return this.hungUp;
  }

  speak(token: string, options: { readonly last: boolean; readonly language: LanguageCode }): void {
    this.text += token;
    if (options.last) {
      const reply = this.text;
      this.text = '';
      this.resolveReply?.(reply);
      this.resolveReply = null;
    }
  }

  sendDigits(): void {
    // The simulated callee never presses keys.
  }

  switchLanguage(): void {
    // The simulated callee has no voice to configure.
  }

  end(): void {
    this.hungUp = true;
  }

  /** Lets the callee hear `hear()` and returns its reply ('' if it said nothing, e.g. it had hung up). */
  async reply(hear: () => Promise<void>): Promise<string> {
    const next = new Promise<string>((resolve) => {
      this.resolveReply = resolve;
    });
    await hear();
    if (this.resolveReply !== null) {
      this.resolveReply = null;
      return '';
    }
    return next;
  }
}

/**
 * A phone network in a box (ADR 0008): `placeCall` answers Hablo's outbound calls through the real
 * webhook and relay socket and puts an in-process agent on the other end: two AI agents talk in text,
 * end to end, without Twilio. It forwards Hablo's keypad tones to the callee (phone menus), waits while
 * Hablo holds silently, posts final statuses to the status callback, and keeps the SMS Hablo sends.
 */
export class SimulatedPhoneNetwork implements OutboundCaller, Messenger {
  readonly sms: SimulatedSms[] = [];

  constructor(private readonly options: SimulatedNetworkOptions) {}

  placeCall(request: PlaceCallRequest): Promise<{ readonly callSid: string }> {
    const callSid = `CA${randomBytes(16).toString('hex')}`;
    void this.run(callSid, request).catch((error: unknown) => {
      this.options.logger.error(
        { callSid, err: error instanceof Error ? error.message : String(error) },
        'simulated call failed',
      );
    });
    return Promise.resolve({ callSid });
  }

  sendSms(message: SimulatedSms): Promise<void> {
    this.sms.push(message);
    this.options.onSms?.(message);
    return Promise.resolve();
  }

  private async run(callSid: string, request: PlaceCallRequest): Promise<void> {
    const { ringMs = 50, maxTurns = 20 } = this.options;
    await new Promise((resolve) => setTimeout(resolve, ringMs));
    const scenario = this.options.scenario?.(request) ?? 'human';
    if (scenario === 'busy' || scenario === 'no-answer') {
      await this.status(request, callSid, scenario, 0);
      return;
    }

    const started = performance.now();
    const { call, twiml } = await SimulatedCall.answer({
      ...this.options,
      answerUrl: request.answerUrl,
      callSid,
      from: request.from,
      to: request.to,
      answeredBy: scenario === 'machine' ? 'machine_start' : 'human',
    });
    if (twiml !== null) {
      const adopted = this.options.takeOver?.(request, call) ?? null;
      await (adopted ?? this.converse(request, call, maxTurns, twiml.greeting));
      await call.hangUp();
    }
    await this.status(request, callSid, 'completed', Math.round((performance.now() - started) / 1000));
  }

  /** Relays words and keys between Hablo (over the socket) and the in-process callee until one hangs up. */
  private async converse(
    request: PlaceCallRequest,
    call: SimulatedCall,
    maxTurns: number,
    /** Hablo's welcome greeting, played on pick-up (the consult and the callback, ADR 0026). */
    greeting = '',
  ): Promise<void> {
    const channel = new CalleeChannel();
    const callee = await this.options.openCallee(channel, request);
    const line = (speaker: TranscriptLine['speaker'], text: string): void => {
      this.options.onLine?.(request, { speaker, text });
    };

    // The callee picks up and speaks first (its greeting or phone menu), unless Hablo greets them first:
    // then they answer what they heard.
    let calleeWords = callee.messages[0]?.role === 'assistant' ? callee.messages[0].text : 'Hello?';
    if (greeting !== '') {
      line('hablo', greeting);
      calleeWords = await channel.reply(async () => {
        await callee.onCallerSpeech(greeting);
      });
    }
    for (let turn = 0; turn < maxTurns; turn += 1) {
      line('callee', calleeWords);
      const heard = await this.hearHablo(call, () => call.say(calleeWords));
      if (heard === null) break;
      if (heard.text !== '') line('hablo', heard.text);
      if (heard.digits !== '') line('hablo', `(presses ${heard.digits})`);
      if (call.ended !== null || channel.hasEnded()) break;

      calleeWords = await channel.reply(async () => {
        if (heard.text !== '') await callee.onCallerSpeech(heard.text);
        for (const digit of heard.digits) await callee.onDigit(digit);
      });
      if (calleeWords.trim() === '' || channel.hasEnded()) {
        if (calleeWords.trim() !== '') line('callee', calleeWords);
        break;
      }
    }
    await callee.close();
  }

  /**
   * What Hablo says or presses next. A quiet reply with no keys (on hold, waiting for the caller's
   * answer) means "keep listening": the callee waits for Hablo to come back. `null` when the call is over.
   */
  private async hearHablo(
    call: SimulatedCall,
    first: () => Promise<Reply>,
  ): Promise<{ readonly text: string; readonly digits: string } | null> {
    const deadline = performance.now() + (this.options.holdMs ?? 120_000);
    let reply = await first();
    for (;;) {
      if (reply.silent) return null;
      const digits = call.takeDigits();
      if (reply.text !== '' || digits !== '' || call.ended !== null) return { text: reply.text, digits };
      const left = deadline - performance.now();
      if (left <= 0) return null;
      reply = await call.nextReply(left);
    }
  }

  private async status(
    request: PlaceCallRequest,
    callSid: string,
    callStatus: string,
    durationSeconds: number,
  ): Promise<void> {
    await postTwilioForm(this.options, request.statusCallbackUrl, {
      AccountSid: 'ACsimulator',
      CallSid: callSid,
      CallStatus: callStatus,
      CallDuration: String(durationSeconds),
      From: request.from,
      To: request.to,
      Direction: 'outbound-api',
    });
  }
}
