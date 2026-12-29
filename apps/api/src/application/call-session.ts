import { type ToolCall, Transcript, type Message } from '../domain/conversation.js';
import { type LanguageCode, matchLanguage } from '../domain/language.js';
import { phrasesFor, saysGoodbye } from '../domain/phrases.js';
import { type CallChannel, type Clock, type LanguageModel, type Logger } from './ports.js';
import { type ToolBox, type ToolContext } from './tools/tool.js';

export interface CallInfo {
  readonly callSid: string;
  readonly callerPhone: string;
  readonly language: LanguageCode;
  /**
   * The first words of the call, guaranteed by code. `relay`: ConversationRelay already spoke it
   * (`welcomeGreeting`). `session`: spoken right before the first words of the first spoken reply:
   * outbound calls wait for the callee's "hello" (ADR 0009) and say nothing to phone menus (ADR 0013).
   */
  readonly greeting: string;
  readonly greetingBy?: 'relay' | 'session';
}

export interface TurnSample {
  readonly callSid: string;
  /** From the caller's final words to the first token sent to text-to-speech. */
  readonly firstTokenMs: number | null;
  readonly turnMs: number;
  readonly toolRounds: number;
}

export interface CallSessionOptions {
  readonly call: CallInfo;
  readonly model: LanguageModel;
  readonly tools: ToolBox;
  readonly channel: CallChannel;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly systemPrompt: (context: { readonly language: LanguageCode; readonly now: Date }) => string;
  readonly onTurn?: (sample: TurnSample) => void;
  /** The caller spoke over Hablo (for the barge-in count). */
  readonly onInterrupt?: () => void;
  /** Waits before hanging up, so the goodbye is heard. Injected to keep tests instant. */
  readonly wait?: (ms: number) => Promise<void>;
  readonly maxToolRounds?: number;
  /**
   * `until-pound` (default): digits are collected until `#` (typing a phone number).
   * `single`: each key is handed over at once, like a phone menu does (the demo receptionist's menu).
   */
  readonly digitMode?: 'until-pound' | 'single';
  /** Every line of the call as it happens, for the live view (ADR 0014). */
  readonly onLine?: (speaker: 'caller' | 'hablo' | 'note' | 'keys', text: string) => void;
  /**
   * Hang up after a reply that ends in a goodbye, even if the model did not call `end_call`. On for the
   * legs with the caller (intake, consult, callback), so nobody is left on an open line.
   */
  readonly endsOnGoodbye?: boolean;
  /**
   * True while Hablo waits for the caller's answer to a question it asked on another line (ADR 0026). The
   * other side's words are kept for context but not sent to the model, which would otherwise fill the
   * hold with narration; at most every `HOLD_REPLY_MS` Hablo says a fixed "still checking" line.
   */
  readonly holding?: () => Promise<boolean>;
  /**
   * Speak each model round only once it is complete, and drop its words when it called one of
   * `silentTools` (ADR 0026). Muse writes narration ("pressed 1; waiting for the next menu") next to
   * press_keys and wait_silently; on the clinic's leg that must never be heard.
   */
  readonly silentTools?: readonly string[];
  /**
   * A reply whose only text came as one piece before a call to one of these tools is a preamble ("Voy a
   * preparar el resumen de tu llamada."): not spoken (ADR 0026). No extra wait: the model held it anyway.
   */
  readonly preambleTools?: readonly string[];
  /**
   * Nobody spoke on the line for this long after Hablo's words had time to be heard, and Hablo is not
   * holding: Hablo picks the call back up.
   */
  readonly quietNudgeMs?: number;
  /** What the quiet-line nudge tells the model; default: carry on with the goal (press a key, speak). */
  readonly quietNote?: string;
  /**
   * With a greeting ConversationRelay plays (`greetingBy: 'relay'`): once it has had time to be heard
   * and this much more passed with nobody speaking, Hablo goes on by itself (a quiet-line nudge). Speech
   * over an uninterruptible greeting is not delivered, so waiting for the other side could last forever.
   */
  readonly afterGreetingMs?: number;
}

interface RunningTurn {
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

const DEFAULT_MAX_TOOL_ROUNDS = 4;
/** Average text-to-speech pace, used only to let a goodbye finish before hanging up. */
const SPOKEN_CHARS_PER_SECOND = 14;
const MAX_GOODBYE_WAIT_MS = 6000;

/** Longest a reply is assumed to take to speak, for the quiet-line nudge. */
const MAX_HEARD_MS = 20_000;

/** Quiet-line nudges in a row before Hablo stops (the other side never answers). */
const MAX_NUDGES = 2;
const QUIET_NOTE =
  'Nobody has spoken for a few seconds. If a phone menu offered options, press the right key now. Otherwise speak: carry on with the goal, or wrap up if it is done.';

/** Least time between two "still checking" lines while Hablo holds for the caller (ADR 0026). */
const HOLD_REPLY_MS = 25_000;

/** Words a caller's sentence needs before Hablo follows its detected language (after the first one). */
const MIN_WORDS_TO_SWITCH = 4;
/** Words the caller's first sentence needs: their opening language was only a guess from their number. */
const MIN_WORDS_FIRST = 2;

function countWords(text: string): number {
  return text.split(/\s+/u).filter((word) => /\p{L}/u.test(word)).length;
}

/** Model failures in a row before Hablo stops apologizing and hangs up. */
const MAX_MODEL_FAILURES = 2;

/**
 * One live phone call (ADR 0002). Pure orchestration: ConversationRelay events in, speech out.
 *
 * - A new caller turn or a barge-in aborts the reply being generated (ADR 0004).
 * - The transcript keeps what the caller heard: interrupted replies are cut where speech stopped.
 * - Tool calls run between model rounds; their effects (language, hang-up) apply to the call.
 * - Any model failure becomes a spoken apology: the caller never hears silence. Two in a row: Hablo says it
 *   is unavailable and hangs up, instead of looping.
 * - On legs with the caller, a reply that ends in a goodbye hangs up even without `end_call`.
 */
export class CallSession {
  private readonly transcript = new Transcript();
  private language: LanguageCode;
  private callerTurns = 0;
  private digits = '';
  private current: RunningTurn | null = null;
  private queue: Promise<void> = Promise.resolve();
  private latestSpeech = 0;
  private ended = false;
  /** Model failures in a row: after `MAX_MODEL_FAILURES`, Hablo apologizes and hangs up. */
  private failuresInARow = 0;
  private nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Nudges since the other side last spoke: at most `MAX_NUDGES`, so a dead line is not talked at forever. */
  private nudges = 0;
  /** Length of Hablo's last reply, to know when it has been heard (quiet-line nudge). */
  private lastSpokenChars = 0;
  /** When Hablo last finished saying something (monotonic ms), for the hold line's pace. */
  private lastSpokeAt = Number.NEGATIVE_INFINITY;
  private pendingOpening: string | null = null;

  constructor(private readonly options: CallSessionOptions) {
    this.language = options.call.language;
    if (options.call.greetingBy === 'session') {
      this.pendingOpening = options.call.greeting;
    } else {
      this.transcript.addAssistant(options.call.greeting);
      // ConversationRelay speaks it, but it is still the first line the caller hears.
      options.onLine?.('hablo', options.call.greeting);
      if (options.afterGreetingMs !== undefined && options.quietNudgeMs !== undefined) {
        this.lastSpokenChars = options.call.greeting.length;
        this.armNudge(options.afterGreetingMs);
      }
    }
  }

  get messages(): readonly Message[] {
    return this.transcript.messages;
  }

  get currentLanguage(): LanguageCode {
    return this.language;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /**
   * The caller finished speaking (`prompt` with `last: true`). Resolves when the reply is complete.
   * Utterances are handled in order; the reply in progress is aborted at once, and when several
   * utterances pile up only the newest one triggers a reply (it answers all of them).
   */
  onCallerSpeech(text: string, detectedLanguage?: string): Promise<void> {
    if (this.ended) return Promise.resolve();
    this.latestSpeech += 1;
    const sequence = this.latestSpeech;
    this.current?.controller.abort();
    const job = this.queue.then(() => this.handleSpeech(sequence, text, detectedLanguage));
    this.queue = job.catch(() => undefined);
    return job;
  }

  /**
   * News from outside the call (ADR 0011): e.g. the caller's answer to a question Hablo asked them on
   * another line. It is added to the conversation, clearly marked, and Hablo replies to it.
   */
  onNote(note: string): Promise<void> {
    if (this.ended) return Promise.resolve();
    this.latestSpeech += 1;
    const sequence = this.latestSpeech;
    this.current?.controller.abort();
    const job = this.queue.then(() => this.handleSpeech(sequence, `[${note}]`, undefined, true));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async handleSpeech(
    sequence: number,
    text: string,
    detectedLanguage?: string,
    isNote = false,
  ): Promise<void> {
    if (this.ended) return;
    this.clearNudge();
    if (!isNote) this.nudges = 0;
    await this.stopCurrentTurn();
    const words = text.trim();
    if (words === '') return;
    const detected = detectedLanguage === undefined ? null : matchLanguage(detectedLanguage);
    // Follow the language the caller speaks, but not on a few misheard words ("2 for 4" for "Sí, por
    // favor" flipped a Spanish call to English, ADR 0026): only on a real sentence, or on a short first
    // sentence (the opening language is only a guess from their number).
    // A single word never does ("Close." for "Hola" flipped a call, ADR 0026).
    const needed = this.callerTurns === 0 ? MIN_WORDS_FIRST : MIN_WORDS_TO_SWITCH;
    if (detected !== null && countWords(words) >= needed) this.language = detected;
    if (!isNote) this.callerTurns += 1;
    this.transcript.addUser(words);
    this.options.onLine?.(isNote ? 'note' : 'caller', isNote ? words.slice(1, -1) : words);
    if (sequence !== this.latestSpeech) return;
    if (!isNote && this.options.holding !== undefined && (await this.options.holding())) {
      this.holdReply();
      this.armNudge();
      return;
    }
    await this.startTurn();
    this.armNudge();
  }

  /**
   * After a turn, wait for the other side. If nobody speaks for `quietNudgeMs` and Hablo is not holding
   * for the caller, a note tells the model to carry on: two agents both waiting must not stall the call.
   */
  private armNudge(firstBase?: number): void {
    const base = firstBase ?? this.options.quietNudgeMs;
    if (base === undefined || this.ended || this.nudges >= MAX_NUDGES) return;
    // Count from when Hablo's words have been heard, not from when they were written: a long sentence
    // takes seconds to speak, and the other side's answer arrives only once they finish talking.
    const ms = base + Math.min((this.lastSpokenChars / SPOKEN_CHARS_PER_SECOND) * 1000, MAX_HEARD_MS);
    this.clearNudge();
    const timer = setTimeout(() => {
      void (async () => {
        this.nudgeTimer = null;
        if (this.ended) return;
        if (this.options.holding !== undefined && (await this.options.holding())) {
          this.armNudge();
          return;
        }
        this.nudges += 1;
        await this.onNote(this.options.quietNote ?? QUIET_NOTE);
      })();
    }, ms);
    timer.unref();
    this.nudgeTimer = timer;
  }

  private clearNudge(): void {
    if (this.nudgeTimer !== null) clearTimeout(this.nudgeTimer);
    this.nudgeTimer = null;
  }

  /** On hold for the caller's answer: a fixed line now and then, never the model (ADR 0026). */
  private holdReply(): void {
    const now = this.options.clock.monotonicMs();
    if (now - this.lastSpokeAt < HOLD_REPLY_MS) return;
    const line = phrasesFor(this.language).stillChecking;
    this.options.channel.speak(line, { last: true, language: this.language });
    this.transcript.addAssistant(line);
    this.options.onLine?.('hablo', line);
    this.lastSpokeAt = now;
  }

  /** The caller spoke over Hablo. `heard` is what text-to-speech had said when it stopped. */
  async onInterrupt(heard: string): Promise<void> {
    this.options.onInterrupt?.();
    const turn = this.current;
    turn?.controller.abort();
    await turn?.done;
    this.transcript.markLastAssistantInterrupted(heard);
  }

  /**
   * Keypad input: digits are collected until `#`, then handed to the model as what the caller typed.
   * Lets anyone enter a phone number exactly, even with a noisy line or a strong accent.
   */
  async onDigit(digit: string): Promise<void> {
    if (this.options.digitMode === 'single') {
      if (/^[0-9*#]$/u.test(digit)) await this.onCallerSpeech(`(pressed ${digit})`);
      return;
    }
    if (digit !== '#') {
      if (/^[0-9*]$/u.test(digit) && this.digits.length < 20) this.digits += digit;
      return;
    }
    const typed = this.digits;
    this.digits = '';
    if (typed === '') return;
    await this.onCallerSpeech(`(typed on the keypad) ${typed}`);
  }

  /** The maximum call time is reached: say so and hang up. */
  async expire(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    await this.stopCurrentTurn();
    const line = phrasesFor(this.language).timeUp;
    this.options.channel.speak(line, { last: true, language: this.language });
    this.transcript.addAssistant(line);
    this.options.onLine?.('hablo', line);
    await this.hangUp('time-limit', line);
  }

  /** The socket closed (caller hung up or Twilio ended the session). */
  async close(): Promise<void> {
    this.ended = true;
    this.clearNudge();
    await this.stopCurrentTurn();
  }

  private async stopCurrentTurn(): Promise<void> {
    const turn = this.current;
    if (turn === null) return;
    turn.controller.abort();
    await turn.done;
  }

  private startTurn(): Promise<void> {
    const controller = new AbortController();
    const done = this.runTurn(controller.signal).finally(() => {
      if (this.current?.controller === controller) this.current = null;
    });
    this.current = { controller, done };
    return done;
  }

  private async runTurn(signal: AbortSignal): Promise<void> {
    const { clock, channel, tools, logger } = this.options;
    const started = clock.monotonicMs();
    const maxRounds = this.options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
    let firstTokenMs: number | null = null;
    let spoken = '';
    let rounds = 0;
    let endReason: string | null = null;
    let quiet = false;
    /** The fixed line spoken when the model failed (the goodbye to wait for). */
    let apology: string | null = null;

    let closed = false;
    const closeReply = (): void => {
      if (closed) return;
      closed = true;
      // The turn's start is close enough for pacing the hold line, and reads the clock no extra time.
      this.lastSpokeAt = started;
      this.lastSpokenChars = spoken.length;
      channel.speak('', { last: true, language: this.language });
      if (spoken.trim() !== '') this.options.onLine?.('hablo', spoken.trim());
    };
    const say = (token: string): void => {
      if (token === '') return;
      // The fixed opening goes before the first words actually spoken, not to a phone menu (ADR 0013).
      if (this.pendingOpening !== null) {
        const opening = this.pendingOpening;
        this.pendingOpening = null;
        this.transcript.addAssistant(opening);
        say(`${opening} `);
      }
      firstTokenMs ??= clock.monotonicMs() - started;
      spoken += token;
      channel.speak(token, { last: false, language: this.language });
    };

    try {
      for (; rounds < maxRounds; rounds += 1) {
        const calls = await this.modelRound(signal, say);
        if (signal.aborted) return;
        if (calls.length === 0) break;
        for (const call of calls) {
          const outcome = await tools.run(call, this.toolContext());
          this.transcript.addToolResult(call.id, call.name, outcome.content);
          const language = outcome.effects?.switchLanguage;
          if (language !== undefined && language !== this.language) {
            this.language = language;
            channel.switchLanguage(language);
          }
          endReason ??= outcome.effects?.endCall ?? null;
          if (outcome.effects?.sendDigits !== undefined) {
            channel.sendDigits(outcome.effects.sendDigits);
            this.options.onLine?.('keys', outcome.effects.sendDigits);
          }
          if (outcome.effects?.quiet === true) quiet = true;
        }
        if (isAborted(signal)) return;
      }
      if (spoken.trim() === '' && !quiet) {
        const line = phrasesFor(this.language).didNotCatch;
        say(line);
        this.transcript.addAssistant(line);
      }
      // A quiet turn still closes with an empty reply: the other side knows Hablo is done for now.
      closeReply();
      this.failuresInARow = 0;
      if (endReason === null && this.options.endsOnGoodbye === true && saysGoodbye(spoken))
        endReason = 'goodbye';
    } catch (error) {
      if (signal.aborted) return;
      logger.error({ callSid: this.options.call.callSid, err: describe(error) }, 'turn failed');
      this.failuresInARow += 1;
      // A model that keeps failing (down, out of quota) must not trap the caller in apologies.
      const givingUp = this.failuresInARow >= MAX_MODEL_FAILURES;
      const phrases = phrasesFor(this.language);
      const line = givingUp ? phrases.unavailable : phrases.technicalProblem;
      channel.speak(line, { last: true, language: this.language });
      closed = true;
      this.transcript.addAssistant(line);
      this.options.onLine?.('hablo', `${spoken} ${line}`.trim());
      if (givingUp) {
        endReason = 'model-unavailable';
        apology = line;
      }
    } finally {
      // An aborted reply is still closed, or ConversationRelay would glue the next reply onto it.
      if (spoken !== '') closeReply();
      if (!signal.aborted) {
        this.options.onTurn?.({
          callSid: this.options.call.callSid,
          firstTokenMs,
          turnMs: clock.monotonicMs() - started,
          toolRounds: rounds,
        });
      }
    }
    if (endReason !== null) await this.hangUp(endReason, apology ?? spoken);
  }

  /** One streamed model reply. Whatever was spoken is recorded, even if the round is aborted. */
  private async modelRound(signal: AbortSignal, say: (token: string) => void): Promise<ToolCall[]> {
    const { model, tools, clock } = this.options;
    let text = '';
    const calls: ToolCall[] = [];
    try {
      const stream = model.respond(
        {
          system: this.options.systemPrompt({ language: this.language, now: clock.now() }),
          messages: this.transcript.messages,
          tools: tools.specs,
        },
        signal,
      );
      const whole = this.options.silentTools !== undefined;
      let preamble: string | null = null;
      for await (const event of stream) {
        if (signal.aborted) break;
        if (event.type === 'text') {
          if (event.beforeTools === true && this.options.preambleTools !== undefined) {
            preamble = event.delta;
            continue;
          }
          text += event.delta;
          if (!whole) say(event.delta);
        } else {
          calls.push(event.call);
        }
      }
      if (preamble !== null && !signal.aborted) {
        const dropped = calls.some((call) => this.options.preambleTools?.includes(call.name) === true);
        if (dropped)
          this.options.logger.info(
            { callSid: this.options.call.callSid, dropped: preamble.slice(0, 120) },
            'preamble not spoken',
          );
        else {
          text += preamble;
          if (!whole) say(preamble);
        }
      }
      if (whole && !signal.aborted && text !== '') {
        const silent = calls.some((call) => this.options.silentTools?.includes(call.name) === true);
        if (silent) {
          this.options.logger.info(
            { callSid: this.options.call.callSid, dropped: text.slice(0, 120) },
            'words next to a silent tool not spoken',
          );
          text = '';
        } else say(text);
      }
    } finally {
      // Unexecuted tool calls are dropped on abort: the history must never hold a call without its result.
      const kept = signal.aborted ? [] : calls;
      if (text !== '' || kept.length > 0) this.transcript.addAssistant(text, kept);
    }
    return signal.aborted ? [] : calls;
  }

  private async hangUp(reason: string, lastLine: string): Promise<void> {
    this.ended = true;
    this.clearNudge();
    const wait =
      this.options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    await wait(Math.min((lastLine.length / SPOKEN_CHARS_PER_SECOND) * 1000, MAX_GOODBYE_WAIT_MS));
    this.options.channel.end({ reason });
  }

  private toolContext(): ToolContext {
    return {
      callSid: this.options.call.callSid,
      callerPhone: this.options.call.callerPhone,
      language: this.language,
      callerTurns: this.callerTurns,
    };
  }
}

/** Reads the signal without TypeScript's narrowing: it can flip during any `await`. */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
