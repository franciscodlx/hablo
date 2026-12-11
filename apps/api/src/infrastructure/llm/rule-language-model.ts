import { type Message } from '../../domain/conversation.js';
import { type LanguageModel, type LlmEvent, type LlmRequest } from '../../application/ports.js';

/**
 * Offline stand-in for Muse (ADR 0003): a few rules that run the intake flow end to end, so the demo,
 * the call simulator and the integration tests work without an API key or network.
 * It is deliberately simple: one utterance with a name and a number becomes a draft, "yes" confirms it,
 * "no / that's all" ends the call. English and Spanish only.
 */
export class RuleLanguageModel implements LanguageModel {
  constructor(private readonly tokenDelayMs = 0) {}

  async *respond(request: LlmRequest, signal: AbortSignal): AsyncIterable<LlmEvent> {
    for (const event of this.decide(request)) {
      if (signal.aborted) return;
      if (this.tokenDelayMs > 0) await sleep(this.tokenDelayMs, signal);
      yield event;
    }
  }

  private decide(request: LlmRequest): LlmEvent[] {
    const messages = request.messages;
    const last = messages.at(-1);
    const spanish = request.system.includes('speaking Spanish');
    const say = (en: string, es: string): LlmEvent[] => speak(spanish ? es : en);

    if (last?.role === 'tool') {
      if (last.content.startsWith('Error'))
        return say(
          'Sorry, could you give me the full number with the country code?',
          'Perdón, ¿me das el número completo con lada internacional?',
        );
      switch (last.name) {
        case 'draft_mission': {
          const name = /Call: (.+?) at /u.exec(last.content)?.[1] ?? 'them';
          return say(
            `Got it. I'll call ${name} for you. Shall I make the call?`,
            `Entendido. Llamo a ${name} por ti. ¿Hago la llamada?`,
          );
        }
        case 'confirm_mission':
          return say(
            "Done. I'll call them now and call you back with the result. Anything else?",
            'Listo. Les llamo ahora y te devuelvo la llamada con el resultado. ¿Algo más?',
          );
        case 'end_call':
          return say('Goodbye!', '¡Hasta luego!');
        default:
          return say('Okay.', 'Muy bien.');
      }
    }

    const text = last?.role === 'user' ? last.text : '';
    const drafted = hasToolResult(messages, 'draft_mission');
    const confirmed = hasToolResult(messages, 'confirm_mission');

    if (confirmed && word(text, "no|nothing|that'?s all|bye|nada|eso es todo|adi[oó]s")) {
      return [toolCall('end_call', { reason: 'completed' })];
    }
    if (drafted && !confirmed && word(text, 'yes|yeah|sure|please do|s[ií]|claro|dale')) {
      return [toolCall('confirm_mission', {})];
    }
    const phone = /\+[\d\s().-]{8,}\d/u.exec(text)?.[0];
    if (phone !== undefined) {
      const name =
        /(?:call|llam\p{L}* a|marc\p{L}* a)\s+(.+?)(?:\s+(?:at|al|en el)\s|,)/iu.exec(text)?.[1] ??
        'the business';
      return [
        toolCall('draft_mission', {
          targetName: name,
          targetPhone: phone,
          targetLanguage: word(text, 'hablan español|speaks? spanish|in spanish') ? 'es-MX' : 'en-US',
          goal: text,
          facts: [],
          limits: [],
        }),
      ];
    }
    return say(
      "Who should I call, and what's their number with the country code?",
      '¿A quién llamo y cuál es su número con lada internacional?',
    );
  }
}

/** Whole-word match that also works with accented letters (`\b` does not). */
function word(text: string, alternatives: string): boolean {
  return new RegExp(`(?<!\\p{L})(?:${alternatives})(?!\\p{L})`, 'iu').test(text);
}

function hasToolResult(messages: readonly Message[], name: string): boolean {
  return messages.some(
    (message) => message.role === 'tool' && message.name === name && !message.content.startsWith('Error'),
  );
}

let callCounter = 0;

function toolCall(name: string, args: Record<string, unknown>): LlmEvent {
  callCounter += 1;
  return { type: 'tool-call', call: { id: `rule-${callCounter}`, name, arguments: args } };
}

/** Splits a reply into word tokens, as a streaming model would. */
function speak(text: string): LlmEvent[] {
  return text.split(/(?<= )/u).map((delta) => ({ type: 'text', delta }));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
