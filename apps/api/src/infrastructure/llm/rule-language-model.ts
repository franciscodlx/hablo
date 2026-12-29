import { type Message } from '../../domain/conversation.js';
import {
  CALLBACK_HEADING,
  CONSULT_HEADING,
  SIMULATED_CALLER_HEADING,
} from '../../application/follow-up-prompts.js';
import { MEMORY_HEADING, PENDING_HEADING } from '../../application/intake-prompt.js';
import { MISSION_BRIEF_HEADING } from '../../application/mission-prompt.js';
import { languageName, type LanguageCode, SUPPORTED_LANGUAGES } from '../../domain/language.js';
import { type LanguageModel, type LlmEvent, type LlmRequest } from '../../application/ports.js';
import { RECEPTIONIST_HEADING } from '../../application/receptionist.js';
import { SMS_REPLY_HEADING } from '../../application/sms-replies.js';

/**
 * Offline stand-in for Muse (ADR 0003): a few rules per persona that run the whole flow end to end, so
 * the demo, the simulators and the integration tests work without an API key or network.
 * Deliberately simple:
 * - intake: one utterance with a name and a number becomes a draft, "yes" confirms, "no" ends the call;
 * - mission: states the goal, accepts the first slot offered, reports the booking, says goodbye;
 * - receptionist: a phone menu, offers two slots, asks the date of birth, books, says goodbye;
 * - consult / callback / simulated caller: ask, answer, report, say thanks.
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
    if (request.system.includes(CONSULT_HEADING)) return consultRules(request);
    if (request.system.includes(CALLBACK_HEADING)) return callbackRules(request);
    if (request.system.includes(SIMULATED_CALLER_HEADING)) return simulatedCallerRules(request);
    if (request.system.includes(SMS_REPLY_HEADING)) return smsReplyRules(request);
    return this.intake(request);
  }

  private intake(request: LlmRequest): LlmEvent[] {
    const messages = request.messages;
    const last = messages.at(-1);
    const spanish = request.system.includes('speaking Spanish');
    const say = (en: string, es: string): LlmEvent[] => speak(spanish ? es : en);

    if (last?.role === 'tool') {
      if (
        last.content.startsWith('Error') &&
        (last.name === 'cancel_pending' || last.name === 'reschedule_pending')
      )
        return say(
          'Sorry, I could not change that call. Could you tell me another time?',
          'Perdón, no pude cambiar esa llamada. ¿Me dices otra hora?',
        );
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
        case 'confirm_mission': {
          const opens = /^Opens: (.+)$/mu.exec(last.content)?.[1];
          if (opens !== undefined)
            return say(
              `Done. They're closed right now, so I'll call them when they open, ${opens}, and call you back with the result. Anything else?`,
              `Listo. Ahorita están cerrados, así que les llamo cuando abran, el ${opens}, y te devuelvo la llamada con el resultado. ¿Algo más?`,
            );
          return say(
            "Done. I'll call them now and call you back with the result. Anything else?",
            'Listo. Les llamo ahora y te devuelvo la llamada con el resultado. ¿Algo más?',
          );
        }
        case 'cancel_pending': {
          const name = /Cancelled the call to (.+?):/u.exec(last.content)?.[1] ?? 'them';
          return say(
            `Done, I cancelled the call to ${name}. Anything else?`,
            `Listo, cancelé la llamada a ${name}. ¿Algo más?`,
          );
        }
        case 'reschedule_pending': {
          const at = /^At: (.+)$/mu.exec(last.content)?.[1] ?? '';
          return say(`Done, I'll call them ${at}. Anything else?`, `Listo, les llamo el ${at}. ¿Algo más?`);
        }
        case 'end_call':
          return say('Goodbye!', '¡Hasta luego!');
        case 'forget_me':
          return say(
            "Done, I've forgotten your calls. Who should I call today?",
            'Listo, ya olvidé tus llamadas. ¿A quién llamo hoy?',
          );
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
    if (word(text, 'forget me|forget my|olv[ií]dame|olvida mis|borra mis')) {
      return [toolCall('forget_me', {})];
    }
    // A call still waiting for a later try (ADR 0022): cancel it, or move it to "tomorrow at 7".
    const pending = pendingCall(request.system);
    if (pending !== null && !drafted) {
      if (word(text, 'cancel|cancela|canc[eé]lala|ya no'))
        return [toolCall('cancel_pending', { missionId: pending.missionId })];
      const hour = /(?:tomorrow|ma[ñn]ana)\D{0,20}(\d{1,2})/iu.exec(text)?.[1];
      if (hour !== undefined)
        return [
          toolCall('reschedule_pending', {
            missionId: pending.missionId,
            localTime: `${pending.tomorrow}T${hour.padStart(2, '0')}:00`,
          }),
        ];
    }
    // A returning caller (ADR 0019): "call the clinic again" reuses a remembered contact.
    const known = rememberedContact(request.system, text);
    if (known !== null && !drafted && word(text, 'again|otra vez|de nuevo')) {
      return [
        toolCall('draft_mission', {
          targetName: known.name,
          targetPhone: known.phone,
          targetLanguage: known.language,
          goal: known.goal ?? text,
          facts: [],
          limits: [],
          ...(known.requester === null ? {} : { requesterName: known.requester }),
        }),
      ];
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

/** The remembered contact a caller refers to ("la clínica"), or the most recent one; with its last goal. */
function rememberedContact(
  system: string,
  text: string,
): {
  name: string;
  phone: string;
  language: LanguageCode;
  goal: string | null;
  requester: string | null;
} | null {
  const at = system.indexOf(MEMORY_HEADING);
  if (at < 0) return null;
  const memory = system.slice(at);
  const contacts = [...memory.matchAll(/^ {2}- (.+?): (\+\d{8,15}), speaks (\w+)$/gmu)].flatMap((match) => {
    const language = SUPPORTED_LANGUAGES.find((code) => languageName(code) === match[3]);
    return match[1] === undefined || match[2] === undefined || language === undefined
      ? []
      : [{ name: match[1], phone: match[2], language }];
  });
  const lower = text.toLowerCase();
  const named = contacts.find((contact) =>
    contact.name
      .toLowerCase()
      .split(/\s+/u)
      .some((part) => part.length > 3 && lower.includes(part)),
  );
  const contact = named ?? contacts[0];
  if (contact === undefined) return null;
  const goal = new RegExp(`^ {2}- \\S+ ${escape(contact.name)}: "(.+?)" →`, 'mu').exec(memory)?.[1] ?? null;
  const requester = /^- Name: (.+?)\. Prefers/mu.exec(memory)?.[1] ?? null;
  return { ...contact, goal, requester: requester === 'unknown' ? null : requester };
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

const SLOT = /((?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day at \d{1,2}:\d{2} [AP]M)/iu;

function lastWords(request: LlmRequest): { readonly role: string; readonly text: string } {
  const last = request.messages.at(-1);
  if (last === undefined) return { role: 'none', text: '' };
  if (last.role === 'tool') return { role: 'tool', text: last.name };
  return { role: last.role, text: last.text };
}

const SPANISH_MONTHS: Readonly<Record<string, string>> = {
  enero: 'January',
  febrero: 'February',
  marzo: 'March',
  abril: 'April',
  mayo: 'May',
  junio: 'June',
  julio: 'July',
  agosto: 'August',
  septiembre: 'September',
  octubre: 'October',
  noviembre: 'November',
  diciembre: 'December',
};

const SPANISH_DAYS: Readonly<Record<string, string>> = {
  monday: 'lunes',
  tuesday: 'martes',
  wednesday: 'miércoles',
  thursday: 'jueves',
  friday: 'viernes',
  saturday: 'sábado',
  sunday: 'domingo',
};

/** "1 de febrero de 1960" → "February 1, 1960": the rule brain's whole translation skill. */
function englishDate(text: string): string {
  const match = /(\d{1,2}) de (\p{L}+) de (\d{4})/u.exec(text);
  const month = match === null ? undefined : SPANISH_MONTHS[(match[2] ?? '').toLowerCase()];
  return match === null || month === undefined ? text : `${month} ${match[1] ?? ''}, ${match[3] ?? ''}`;
}

/** "Tuesday at 9:00 AM" → "el martes a las 9:00 AM". */
function spanishSlot(slot: string): string {
  const [day = '', time = ''] = slot.split(' at ');
  return `el ${SPANISH_DAYS[day.toLowerCase()] ?? day} a las ${time}`;
}

function userTexts(request: LlmRequest): string[] {
  return request.messages.flatMap((message) => (message.role === 'user' ? [message.text] : []));
}

/** Hablo calling the target on the caller's behalf. */
function missionRules(request: LlmRequest): LlmEvent[] {
  const last = lastWords(request);
  const name = /on behalf of (.+?), who speaks/u.exec(request.system)?.[1] ?? 'my client';
  const callerSpanish = request.system.includes('who speaks Spanish');
  if (last.role === 'tool') {
    switch (last.text) {
      case 'report_outcome':
        return [
          ...speak('Perfect, thank you so much for your help. Goodbye!'),
          toolCall('end_call', { reason: 'completed' }),
        ];
      case 'ask_caller':
        return [toolCall('wait_silently', {})];
      default:
        return [];
    }
  }
  const heard = last.role === 'user' ? last.text : '';
  const askedCaller = hasToolResult(request.messages, 'ask_caller');
  const answer = /^\[.+ answered your question ".*": (.+)\]$/u.exec(heard)?.[1];

  if (/press 1/iu.test(heard) && /appointment/iu.test(heard))
    return [toolCall('press_keys', { digits: '1' })];
  if (answer !== undefined)
    return speak(`Thank you for waiting. The date of birth is ${englishDate(answer)}.`);
  if (/^\[.+ could not be reached/u.test(heard)) {
    return [
      ...speak(`I'm sorry, I couldn't reach ${name}. I'll ask them to call you back.`),
      toolCall('report_outcome', {
        status: 'needs_caller',
        summary: "The clinic needs the patient's date of birth to confirm the booking.",
        callerSummary: callerSpanish
          ? 'La clínica necesita tu fecha de nacimiento para confirmar la cita.'
          : 'The clinic needs your date of birth to confirm the booking.',
        details: [],
      }),
    ];
  }
  if (/date of birth/iu.test(heard) && !askedCaller) {
    return [
      ...speak(`One moment please, let me check with ${name}.`),
      toolCall('ask_caller', { question: "What is the patient's date of birth?" }),
    ];
  }
  if (askedCaller && !userTexts(request).some((text) => text.startsWith('['))) {
    return [toolCall('wait_silently', {})];
  }
  if (/confirmation|all set|booked/iu.test(heard)) {
    const slot = SLOT.exec(heard)?.[1];
    const code = /SF-\d{4}/u.exec(heard)?.[0];
    const codeText = code === undefined ? '' : `, confirmation ${code}`;
    return [
      toolCall('report_outcome', {
        status: 'achieved',
        summary: `Booked ${slot ?? 'the appointment'}${codeText}.`,
        callerSummary: callerSpanish
          ? `Quedó tu cita ${slot === undefined ? '' : spanishSlot(slot)}${code === undefined ? '' : `, confirmación ${code}`}.`
          : `Booked ${slot ?? 'the appointment'}${codeText}.`,
        details: [slot, code].filter((detail): detail is string => detail !== undefined),
      }),
    ];
  }
  const slot = SLOT.exec(heard)?.[1];
  if (slot !== undefined) return speak(`${slot} works well. Please book it under ${name}.`);
  const goal = /^Goal: (.+)$/mu.exec(request.system)?.[1]?.trim() ?? 'ask a quick question';
  const goalStated = request.messages.some(
    (message) => message.role === 'assistant' && message.text.startsWith("I'm calling to"),
  );
  if (!goalStated)
    return speak(`I'm calling to ${goal.charAt(0).toLowerCase()}${goal.slice(1).replace(/\.$/u, '')}.`);
  return speak('Could you tell me what is possible?');
}

/** The demo receptionist of the fictional clinic, behind a phone menu. */
function receptionistRules(request: LlmRequest): LlmEvent[] {
  const last = lastWords(request);
  if (last.role === 'tool') return [];
  const heard = last.text;
  if (heard === '(pressed 1)')
    return speak('Sunrise Family Clinic, this is Maya speaking. How can I help you?');
  if (heard === '(pressed 2)') return speak('Billing is closed today. I can help you with appointments.');
  if (word(heard, 'goodbye|bye|adi[oó]s')) {
    return [
      ...speak("You're welcome. Have a great day, goodbye!"),
      toolCall('end_call', { reason: 'completed' }),
    ];
  }
  if (/one moment|check with|hold/iu.test(heard)) return speak("Sure, I'll hold.");
  const everything = userTexts(request).join(' ');
  const slot = SLOT.exec(heard)?.[1] ?? SLOT.exec(everything)?.[1];
  const patient = /under (\p{Lu}\p{L}+(?: \p{Lu}\p{L}+)?)/u.exec(everything)?.[1] ?? 'your patient';
  if (/date of birth is/iu.test(heard) && slot !== undefined) {
    return speak(
      `Thank you. You're all set: ${slot} for ${patient}. Your confirmation code is SF-4821. Anything else?`,
    );
  }
  if (slot !== undefined && /book|works|reserve/iu.test(heard)) {
    return speak(`Happy to. Since ${patient} is a new patient, I need the date of birth first.`);
  }
  if (/appointment|check-?up|book|cita/iu.test(heard)) {
    return speak('Sure. I have Tuesday at 9:00 AM or Thursday at 10:30 AM. Which works better?');
  }
  return speak('Of course. How can I help you today?');
}

/** Hablo asking the caller a question while the target holds (ADR 0011). */
function consultRules(request: LlmRequest): LlmEvent[] {
  const last = lastWords(request);
  const spanish = request.system.includes('Speak Spanish');
  if (last.role === 'tool') {
    return last.text === 'relay_answer'
      ? [
          ...speak(
            spanish
              ? 'Gracias, se lo digo ahora mismo. ¡Hasta luego!'
              : "Thanks, I'll pass it on right away. Bye!",
          ),
          toolCall('end_call', { reason: 'completed' }),
        ]
      : [];
  }
  const asked = request.messages.some(
    (message) => message.role === 'assistant' && message.text.includes('?'),
  );
  if (!asked) {
    return speak(spanish ? '¿Cuál es tu fecha de nacimiento?' : 'What is your date of birth?');
  }
  return [toolCall('relay_answer', { answer: last.text })];
}

/** Hablo calling the caller back with the result (ADR 0012). */
function callbackRules(request: LlmRequest): LlmEvent[] {
  const last = lastWords(request);
  const spanish = request.system.includes('Speak Spanish');
  if (last.role === 'tool') return [];
  // The opening is played on pick-up (ADR 0026) and is the first assistant line: the result comes after it.
  const reported =
    request.messages.filter((message) => message.role === 'assistant' && message.text !== '').length > 1;
  if (!reported) {
    const result =
      /^Say this first: (.+)$/mu.exec(request.system)?.[1] ??
      /Tell them: "(.+)"$/mu.exec(request.system)?.[1] ??
      '';
    return speak(`${result} ${spanish ? '¿Tienes alguna pregunta?' : 'Any questions?'}`);
  }
  return [
    ...speak(spanish ? '¡Con gusto! Hasta luego.' : 'My pleasure. Goodbye!'),
    toolCall('end_call', { reason: 'completed' }),
  ];
}

/** The caller, played by the simulated phone network: answers and says thanks. */
function simulatedCallerRules(request: LlmRequest): LlmEvent[] {
  const last = lastWords(request);
  if (last.role === 'tool') return [];
  const spanish = request.system.includes('in Spanish');
  const heard = last.text;
  if (word(heard, 'hasta luego|adi[oó]s|goodbye|bye')) {
    return [...speak(spanish ? 'Adiós.' : 'Bye.'), toolCall('end_call', { reason: 'completed' })];
  }
  if (/fecha de nacimiento|date of birth/iu.test(heard)) {
    return speak(spanish ? 'Nací el 1 de febrero de 1960.' : 'February 1st, 1960.');
  }
  return speak(spanish ? 'Perfecto, muchas gracias.' : 'Perfect, thank you.');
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

/** Waits between tokens; stops early on abort. Removes its listener either way (one per token). */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The first pending call listed in the intake prompt (ADR 0022), and tomorrow's date where it rings. */
function pendingCall(system: string): { readonly missionId: string; readonly tomorrow: string } | null {
  const at = system.indexOf(PENDING_HEADING);
  if (at < 0) return null;
  const section = system.slice(at);
  const missionId = /- mission (\S+):/u.exec(section)?.[1];
  const today = /Local time there now: (\d{4})-(\d{2})-(\d{2})/u.exec(section);
  if (missionId === undefined || today === null) return null;
  const next = new Date(Date.UTC(Number(today[1]), Number(today[2]) - 1, Number(today[3]) + 1));
  return { missionId, tomorrow: next.toISOString().slice(0, 10) };
}

/** A text reply to a pending call (ADR 0023): cancel, "tomorrow 7", or not understood. */
function smsReplyRules(request: LlmRequest): LlmEvent[] {
  const last = request.messages.at(-1);
  const text = last?.role === 'user' ? last.text : '';
  if (word(text, 'cancel|cancela|cancelar|annuler|anular|ya no')) return [toolCall('cancel_pending', {})];
  const hour = /(?:tomorrow|ma[ñn]ana|amanh[aã]|demain)\D{0,12}(\d{1,2})/iu.exec(text)?.[1];
  const today = /Local time there now: (\d{4})-(\d{2})-(\d{2})/u.exec(request.system);
  if (hour !== undefined && today !== null) {
    const next = new Date(Date.UTC(Number(today[1]), Number(today[2]) - 1, Number(today[3]) + 1));
    return [
      toolCall('reschedule_pending', {
        localTime: `${next.toISOString().slice(0, 10)}T${hour.padStart(2, '0')}:00`,
      }),
    ];
  }
  return [toolCall('not_understood', {})];
}
