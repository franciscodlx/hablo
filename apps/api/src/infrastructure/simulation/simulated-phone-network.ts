import { randomBytes } from 'node:crypto';

import { type CallSession } from '../../application/call-session.js';
import {
  type CallChannel,
  type Logger,
  type OutboundCaller,
  type PlaceCallRequest,
} from '../../application/ports.js';
import { type LanguageCode } from '../../domain/language.js';
import { postTwilioForm, SimulatedCall, type SimulatorEndpoint } from './simulated-call.js';

/** How a simulated callee answers: a person, an answering machine, or nobody. */
export type AnswerScenario = 'human' | 'machine' | 'no-answer' | 'busy';

/** One exchange of the simulated call, for transcripts in the demo and the tests. */
export interface TranscriptLine {
  readonly speaker: 'hablo' | 'callee';
  readonly text: string;
}

export interface SimulatedNetworkOptions extends SimulatorEndpoint {
  /** Builds the in-process callee (the demo receptionist) speaking through `channel`. */
  readonly openCallee: (channel: CallChannel) => CallSession;
  readonly logger: Logger;
  readonly scenario?: (to: string) => AnswerScenario;
  readonly ringMs?: number;
  readonly maxTurns?: number;
  readonly onLine?: (callSid: string, line: TranscriptLine) => void;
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
 * A phone network in a box (ADR 0008): `placeCall` answers Hablo's outbound call through the real
 * webhook and relay socket, and puts the demo receptionist on the other end, in-process. Two AI agents
 * talk in text, end to end, without Twilio. Final statuses go to the status callback like Twilio's.
 */
export class SimulatedPhoneNetwork implements OutboundCaller {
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

  private async run(callSid: string, request: PlaceCallRequest): Promise<void> {
    const { ringMs = 50, maxTurns = 16 } = this.options;
    await new Promise((resolve) => setTimeout(resolve, ringMs));
    const scenario = this.options.scenario?.(request.to) ?? 'human';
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
      await this.converse(callSid, call, maxTurns);
      await call.hangUp();
    }
    await this.status(request, callSid, 'completed', Math.round((performance.now() - started) / 1000));
  }

  /** Relays words between Hablo (over the socket) and the in-process callee until one hangs up. */
  private async converse(callSid: string, call: SimulatedCall, maxTurns: number): Promise<void> {
    const channel = new CalleeChannel();
    const callee = this.options.openCallee(channel);
    const line = (speaker: TranscriptLine['speaker'], text: string): void => {
      this.options.onLine?.(callSid, { speaker, text });
    };

    // The callee picks up and speaks first (its greeting); Hablo answers with its opening.
    let calleeWords = callee.messages[0]?.role === 'assistant' ? callee.messages[0].text : 'Hello?';
    for (let turn = 0; turn < maxTurns; turn += 1) {
      line('callee', calleeWords);
      const reply = await call.say(calleeWords, 'en-US');
      if (reply.silent) break;
      line('hablo', reply.text);
      if (call.ended !== null || channel.hasEnded()) break;
      calleeWords = await channel.reply(() => callee.onCallerSpeech(reply.text));
      if (calleeWords.trim() === '' || channel.hasEnded()) {
        if (calleeWords.trim() !== '') line('callee', calleeWords);
        break;
      }
    }
    await callee.close();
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
