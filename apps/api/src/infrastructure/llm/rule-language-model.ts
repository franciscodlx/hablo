import { type Message } from '../../domain/conversation.js';
import { MISSION_BRIEF_HEADING } from '../../application/mission-prompt.js';
import { type LanguageModel, type LlmEvent, type LlmRequest } from '../../application/ports.js';
import { RECEPTIONIST_HEADING } from '../../application/receptionist.js';

/**
 * Offline stand-in for Muse (ADR 0003): a few rules per persona that run the whole flow end to end, so
 * the demo, the simulators and the integration tests work without an API key or network.
 * Deliberately simple:
 * - intake: one utterance with a name and a number becomes a draft, "yes" confirms, "no" ends the call;
 * - mission: states the goal, accepts the first slot offered, reports the booking, says goodbye;
 * - receptionist: offers two slots, books the one asked for, says goodbye.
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
    if (request.system.includes(MISSION_BRIEF_HEADING)) return missionRules(request);
    if (request.system.includes(RECEPTIONIST_HEADING)) return receptionistRules(request);
    return this.intake(request);
  }

  private intake(request: LlmRequest): LlmEvent[] {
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
      const requester = /(?:my name is|me llamo|a nombre de|soy)\s+(\p{Lu}\p{L}+(?:\s\p{Lu}\p{L}+)?)/u.exec(
        text,
      )?.[1];
      const name =
        /(?:call|llam\p{L}* a|marc\p{L}* a)\s+(.+?)(?:\s+(?:at|al|en el)\s|,)/iu.exec(text)?.[1] ??
        'the business';
      return [
        toolCall('draft_mission', {
          targetName: name,
          targetPhone: phone,
          targetLanguage: word(text, 'hablan español|speaks? spanish|in spanish') ? 'es-MX' : 'en-US',
          goal: word(text, 'cita|appointment|chequeo|check-?up')
            ? 'Book a check-up appointment next week'
            : text,
          facts: [],
          limits: [],
          ...(requester === undefined ? {} : { requesterName: requester }),
        }),
      ];
    }
    return say(
      "Who should I call, and what's their number with the country code?",
      '¿A quién llamo y cuál es su número con lada internacional?',
    );
  }
}

const SLOT = /((?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day at \d{1,2}:\d{2} [AP]M)/iu;

function lastWords(request: LlmRequest): { readonly role: string; readonly text: string } {
  const last = request.messages.at(-1);
  if (last === undefined) return { role: 'none', text: '' };
  if (last.role === 'tool') return { role: 'tool', text: last.name };
  return { role: last.role, text: last.text };
}

/** Hablo calling the target on the caller's behalf. */
function missionRules(request: LlmRequest): LlmEvent[] {
  const last = lastWords(request);
  if (last.role === 'tool') {
    return last.text === 'report_outcome'
      ? [
          ...speak('Perfect, thank you so much for your help. Goodbye!'),
          toolCall('end_call', { reason: 'completed' }),
        ]
      : [];
  }
  const name = /on behalf of (.+?)\. You already/u.exec(request.system)?.[1] ?? 'my client';
  const goal = /^Goal: (.+)$/mu.exec(request.system)?.[1]?.trim() ?? 'ask a quick question';
  const heard = last.role === 'user' ? last.text : '';
  if (/confirmation|all set|booked/iu.test(heard)) {
    const slot = SLOT.exec(heard)?.[1];
    const code = /SF-\d{4}/u.exec(heard)?.[0];
    return [
      toolCall('report_outcome', {
        status: 'achieved',
        summary: `Booked ${slot ?? 'the appointment'}${code === undefined ? '' : `, confirmation ${code}`}.`,
        details: [heard],
      }),
    ];
  }
  const slot = SLOT.exec(heard)?.[1];
  if (slot !== undefined) return speak(`${slot} works well. Please book it under ${name}.`);
  const goalStated = request.messages.some(
    (message) => message.role === 'assistant' && message.text.startsWith("I'm calling to"),
  );
  if (!goalStated)
    return speak(`I'm calling to ${goal.charAt(0).toLowerCase()}${goal.slice(1).replace(/\.$/u, '')}.`);
  return speak('Could you tell me what is possible?');
}

/** The demo receptionist of the fictional clinic. */
function receptionistRules(request: LlmRequest): LlmEvent[] {
  const last = lastWords(request);
  if (last.role === 'tool') return [];
  const heard = last.text;
  if (word(heard, 'goodbye|bye|adi[oó]s')) {
    return [
      ...speak("You're welcome. Have a great day, goodbye!"),
      toolCall('end_call', { reason: 'completed' }),
    ];
  }
  const slot = SLOT.exec(heard)?.[1];
  if (slot !== undefined && /book|works|reserve/iu.test(heard)) {
    const patient = /under (\p{Lu}\p{L}+(?: \p{Lu}\p{L}+)?)/u.exec(heard)?.[1] ?? 'your patient';
    return speak(`You're all set: ${slot} for ${patient}. Your confirmation code is SF-4821. Anything else?`);
  }
  if (/appointment|check-?up|book|cita/iu.test(heard)) {
    return speak('Sure. I have Tuesday at 9:00 AM or Thursday at 10:30 AM. Which works better?');
  }
  return speak('Of course. How can I help you today?');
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
