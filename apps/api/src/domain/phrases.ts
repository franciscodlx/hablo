import { timeZonesFor } from './business-hours.js';
import { type LanguageCode } from './language.js';

/**
 * Fixed lines Hablo says without the model: the greeting (played by Twilio before the socket is used),
 * and the graceful-failure lines that must work even when the model is down.
 */
export interface Phrases {
  readonly greeting: string;
  readonly didNotCatch: string;
  readonly technicalProblem: string;
  readonly busy: string;
  readonly timeUp: string;
  /** The model keeps failing: Hablo apologizes and hangs up instead of looping. */
  readonly unavailable: string;
  /** Said to the other side, at most now and then, while Hablo waits for the caller's answer (ADR 0026). */
  readonly stillChecking: string;
}

const PHRASES: Readonly<Record<LanguageCode, Phrases>> = {
  'en-US': {
    greeting:
      "Hi, I'm Hablo, an AI assistant. Tell me who you need me to call and what for, and I'll make the call for you. You can speak any language.",
    didNotCatch: "Sorry, I didn't catch that. Could you say it again?",
    technicalProblem: "Sorry, I'm having a technical problem. Please give me a moment and say that again.",
    busy: 'Hablo is helping other callers right now. Please call again in a few minutes. Goodbye.',
    timeUp: "We've reached the time limit for this call. Your request is saved. Goodbye.",
    unavailable: "I'm sorry, Hablo isn't available right now. Please call again a little later. Goodbye.",
    stillChecking: "Thank you, I'm still checking. One moment, please.",
  },
  'es-MX': {
    greeting:
      'Hola, soy Hablo, un asistente de inteligencia artificial. Dime a quién necesitas que llame y para qué, y yo hago la llamada por ti. Puedes hablarme en cualquier idioma.',
    didNotCatch: 'Perdón, no te entendí. ¿Me lo repites?',
    technicalProblem: 'Perdón, tengo un problema técnico. Dame un momento y repítemelo, por favor.',
    busy: 'Hablo está atendiendo otras llamadas en este momento. Llama de nuevo en unos minutos. Hasta luego.',
    timeUp: 'Llegamos al límite de tiempo de esta llamada. Tu solicitud quedó guardada. Hasta luego.',
    unavailable:
      'Lo siento, Hablo no está disponible en este momento. Llama de nuevo en un rato. Hasta luego.',
    stillChecking: 'Gracias, sigo consultando. Un momento, por favor.',
  },
  'pt-BR': {
    greeting:
      'Olá, eu sou o Hablo, um assistente de inteligência artificial. Diga para quem você precisa que eu ligue e por quê, e eu faço a ligação por você. Pode falar em qualquer idioma.',
    didNotCatch: 'Desculpe, não entendi. Pode repetir?',
    technicalProblem: 'Desculpe, estou com um problema técnico. Me dê um momento e repita, por favor.',
    busy: 'O Hablo está atendendo outras pessoas agora. Ligue de novo em alguns minutos. Tchau.',
    timeUp: 'Chegamos ao limite de tempo desta ligação. Seu pedido foi salvo. Tchau.',
    unavailable: 'Desculpe, o Hablo não está disponível agora. Ligue de novo daqui a pouco. Tchau.',
    stillChecking: 'Obrigado, ainda estou verificando. Um momento, por favor.',
  },
  'fr-FR': {
    greeting:
      "Bonjour, je suis Hablo, un assistant d'intelligence artificielle. Dites-moi qui je dois appeler et pourquoi, et je passe l'appel pour vous. Vous pouvez parler dans n'importe quelle langue.",
    didNotCatch: "Pardon, je n'ai pas compris. Pouvez-vous répéter ?",
    technicalProblem:
      "Pardon, j'ai un problème technique. Laissez-moi un instant et répétez, s'il vous plaît.",
    busy: "Hablo aide d'autres personnes en ce moment. Rappelez dans quelques minutes. Au revoir.",
    timeUp: "Nous avons atteint la durée maximale de l'appel. Votre demande est enregistrée. Au revoir.",
    unavailable: "Désolé, Hablo n'est pas disponible pour le moment. Rappelez un peu plus tard. Au revoir.",
    stillChecking: "Merci, je vérifie encore. Un instant, s'il vous plaît.",
  },
};

export function phrasesFor(language: LanguageCode): Phrases {
  return PHRASES[language];
}

const FAREWELL =
  /(?:^|[\s,.;:¡!])(?:adiós|adios|hasta luego|hasta pronto|nos vemos|goodbye|bye|take care|tchau|até logo|até mais|adeus|au revoir|à bientôt|bonne journée)[\s.!]*$/iu;

/**
 * Whether a reply ends the conversation with a goodbye (in any of the four languages, as the caller may
 * switch): its last words are a farewell, not a question. Hablo then hangs up even if the model forgot
 * to call `end_call`, so the caller is never left on an open line.
 */
export function saysGoodbye(reply: string): boolean {
  const text = reply.trim();
  if (text === '' || text.endsWith('?')) return false;
  return FAREWELL.test(text);
}

/**
 * Greeting of a returning, verified caller (ADR 0019): by name, and saying Hablo remembers, so memory is
 * never a surprise. They can ask Hablo to forget them at any time.
 */
export function welcomeBack(language: LanguageCode, name: string): string {
  const first = name.trim().split(/\s+/u)[0] ?? name;
  switch (language) {
    case 'es-MX':
      return `Hola de nuevo, ${first}. Soy Hablo. Recuerdo tus llamadas recientes; si prefieres que las olvide, dímelo. ¿A quién llamo hoy?`;
    case 'pt-BR':
      return `Olá de novo, ${first}. Sou o Hablo. Lembro das suas ligações recentes; se preferir que eu esqueça, é só dizer. Para quem eu ligo hoje?`;
    case 'fr-FR':
      return `Re-bonjour, ${first}. C'est Hablo. Je me souviens de vos appels récents ; si vous préférez que je les oublie, dites-le-moi. Qui dois-je appeler aujourd'hui ?`;
    case 'en-US':
      return `Welcome back, ${first}. It's Hablo. I remember your recent calls; if you'd rather I forget them, just say so. Who should I call today?`;
  }
}

/**
 * First words of every outbound call, spoken before anything the model says: the AI disclosure is
 * guaranteed by code, not left to the prompt (ADR 0009). The model continues the same reply with the goal.
 */
export function outboundOpening(language: LanguageCode, onBehalfOf: string | undefined): string {
  const name = onBehalfOf?.trim();
  switch (language) {
    case 'en-US':
      return `Hello, this is Hablo, an AI assistant calling on behalf of ${name ?? 'a client'}.`;
    case 'es-MX':
      return `Hola, le habla Hablo, un asistente de inteligencia artificial, en nombre de ${name ?? 'un cliente'}.`;
    case 'pt-BR':
      return `Olá, aqui é o Hablo, um assistente de inteligência artificial, ligando em nome de ${name ?? 'um cliente'}.`;
    case 'fr-FR':
      return `Bonjour, ici Hablo, un assistant d'intelligence artificielle, j'appelle de la part de ${name ?? 'un client'}.`;
  }
}

/** Why a mission failed, in words for the caller. */
function failureWords(language: LanguageCode, failure: string | null): string {
  const reason = failure ?? '';
  const table: Readonly<Record<LanguageCode, readonly [string, string, string, string, string]>> = {
    'en-US': [
      'nobody answered',
      'the line was busy',
      'it went to voicemail',
      'they are closed right now',
      'the call could not be completed',
    ],
    'es-MX': [
      'nadie contestó',
      'la línea estaba ocupada',
      'entró el buzón de voz',
      'están cerrados en este momento',
      'no se pudo completar la llamada',
    ],
    'pt-BR': [
      'ninguém atendeu',
      'a linha estava ocupada',
      'caiu na caixa postal',
      'estão fechados agora',
      'não foi possível completar a ligação',
    ],
    'fr-FR': [
      "personne n'a répondu",
      'la ligne était occupée',
      'je suis tombé sur la messagerie',
      'ils sont fermés en ce moment',
      "l'appel n'a pas pu aboutir",
    ],
  };
  const [noAnswer, busy, voicemail, closed, other] = table[language];
  if (reason === 'no-answer') return noAnswer;
  if (reason === 'busy' || reason === 'hablo-busy') return busy;
  if (reason === 'voicemail') return voicemail;
  if (reason === 'closed') return closed;
  return other;
}

/** What Hablo tells the caller about the mission: the outcome, or why it failed. */
export interface MissionReport {
  readonly targetName: string;
  readonly requesterName?: string;
  readonly outcome: {
    readonly callerSummary: string;
    readonly details: readonly string[];
    readonly status?: string;
  } | null;
  readonly failure: string | null;
  /** Tries made so far (ADR 0021). */
  readonly attempts?: number;
}

/** First words of the callback, fixed in code (ADR 0012). The model continues with the details. */
export function callbackOpening(language: LanguageCode, report: MissionReport): string {
  const name = report.requesterName?.trim();
  switch (language) {
    case 'en-US':
      return `Hi${name === undefined ? '' : ` ${name}`}, this is Hablo, calling you back about your call to ${report.targetName}.`;
    case 'es-MX':
      return `Hola${name === undefined ? '' : ` ${name}`}, soy Hablo, te llamo con el resultado de tu llamada a ${report.targetName}.`;
    case 'pt-BR':
      return `Olá${name === undefined ? '' : ` ${name}`}, aqui é o Hablo, retornando sobre a sua ligação para ${report.targetName}.`;
    case 'fr-FR':
      return `Bonjour${name === undefined ? '' : ` ${name}`}, ici Hablo, je vous rappelle au sujet de votre appel à ${report.targetName}.`;
  }
}

/**
 * The result left on the caller's voicemail when the callback reaches it (ADR 0026): who is calling, the
 * result in the caller's language (or why it failed), goodbye. No model needed.
 */
export function voicemailResult(language: LanguageCode, report: MissionReport): string {
  const result = report.outcome?.callerSummary.trim();
  const body = result === undefined || result === '' ? failureReport(language, report) : result;
  const bye: Readonly<Record<LanguageCode, string>> = {
    'en-US': 'Goodbye.',
    'es-MX': 'Hasta luego.',
    'pt-BR': 'Tchau.',
    'fr-FR': 'Au revoir.',
  };
  return `${callbackOpening(language, report)} ${body} ${bye[language]}`;
}

/** First words of a live consult (ADR 0011): Hablo is on the other line and needs an answer. */
export function consultOpening(
  language: LanguageCode,
  requesterName: string | undefined,
  targetName: string,
): string {
  const name = requesterName?.trim();
  switch (language) {
    case 'en-US':
      return `Hi${name === undefined ? '' : ` ${name}`}, it's Hablo. I'm on the line with ${targetName} and they need something from you.`;
    case 'es-MX':
      return `Hola${name === undefined ? '' : ` ${name}`}, soy Hablo. Estoy en la llamada con ${targetName} y necesitan un dato tuyo.`;
    case 'pt-BR':
      return `Olá${name === undefined ? '' : ` ${name}`}, é o Hablo. Estou na linha com ${targetName} e eles precisam de uma informação sua.`;
    case 'fr-FR':
      return `Bonjour${name === undefined ? '' : ` ${name}`}, c'est Hablo. Je suis en ligne avec ${targetName} et ils ont besoin d'une information.`;
  }
}

const SMS_LIMIT = 600;

/** The SMS summary sent to the caller when the mission ends (ADR 0012). Plain text, no links. */
export function smsSummary(language: LanguageCode, report: MissionReport, callHablo?: string): string {
  const failed = failureWords(language, report.failure) + triesWords(language, report.attempts ?? 0);
  const details = report.outcome?.details.slice(0, 3).join(' · ') ?? '';
  const result = report.outcome?.callerSummary;
  const lines: Readonly<Record<LanguageCode, string>> = {
    'en-US':
      result === undefined
        ? `Hablo: I could not complete your call to ${report.targetName}: ${failed}. Call me again to retry.`
        : `Hablo: your call to ${report.targetName}. ${result}`,
    'es-MX':
      result === undefined
        ? `Hablo: no pude completar tu llamada a ${report.targetName}: ${failed}. Llámame de nuevo para reintentar.`
        : `Hablo: tu llamada a ${report.targetName}. ${result}`,
    'pt-BR':
      result === undefined
        ? `Hablo: não consegui completar sua ligação para ${report.targetName}: ${failed}. Ligue de novo para tentar outra vez.`
        : `Hablo: sua ligação para ${report.targetName}. ${result}`,
    'fr-FR':
      result === undefined
        ? `Hablo : je n'ai pas pu joindre ${report.targetName} : ${failed}. Rappelez-moi pour réessayer.`
        : `Hablo : votre appel à ${report.targetName}. ${result}`,
  };
  // The other side needs the caller (a choice, a detail): say how to get back to Hablo.
  const callMe =
    callHablo !== undefined && report.outcome?.status === 'needs_caller'
      ? ` ${CALL_ME_BACK[language]} ${displayPhone(callHablo)}.`
      : '';
  const text = (details === '' ? lines[language] : `${lines[language]} (${details})`) + callMe;
  return text.length <= SMS_LIMIT ? text : `${text.slice(0, SMS_LIMIT - 1)}…`;
}

const CALL_ME_BACK: Readonly<Record<LanguageCode, string>> = {
  'en-US': 'To decide, call me at',
  'es-MX': 'Para decidir, llámame al',
  'pt-BR': 'Para decidir, me ligue no',
  'fr-FR': 'Pour décider, appelez-moi au',
};

/** What to say on the callback when the mission failed: no model needed. */
export function failureReport(language: LanguageCode, report: MissionReport): string {
  const failed = failureWords(language, report.failure) + triesWords(language, report.attempts ?? 0);
  switch (language) {
    case 'en-US':
      return `I'm sorry, I couldn't complete it: ${failed}. You can call me again anytime to retry.`;
    case 'es-MX':
      return `Lo siento, no pude completarla: ${failed}. Puedes llamarme de nuevo cuando quieras para reintentar.`;
    case 'pt-BR':
      return `Sinto muito, não consegui: ${failed}. Pode me ligar de novo quando quiser para tentar outra vez.`;
    case 'fr-FR':
      return `Désolé, je n'ai pas pu aboutir : ${failed}. Vous pouvez me rappeler quand vous voulez pour réessayer.`;
  }
}

/** ", after 3 tries": said only when Hablo tried more than once. */
function triesWords(language: LanguageCode, attempts: number): string {
  if (attempts < 2) return '';
  switch (language) {
    case 'en-US':
      return `, after ${attempts} tries`;
    case 'es-MX':
      return `, después de ${attempts} intentos`;
    case 'pt-BR':
      return `, depois de ${attempts} tentativas`;
    case 'fr-FR':
      return `, après ${attempts} essais`;
  }
}

/**
 * A moment for the caller: weekday and time in their own time zone (or the place's, if their number does
 * not say), always with the zone, so "9:00" is never ambiguous.
 */
export function whenWords(
  language: LanguageCode,
  at: Date,
  callerPhone: string,
  targetPhone: string,
): string {
  const timeZone = timeZonesFor(callerPhone)[0] ?? timeZonesFor(targetPhone)[0] ?? 'UTC';
  return new Intl.DateTimeFormat(language, {
    timeZone,
    weekday: 'long',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(at);
}

/**
 * The SMS sent when a try reached nobody and another one is scheduled (ADR 0021): why, and when Hablo
 * tries again. The caller hears from Hablo again when it is done.
 *
 * `callHablo`: Hablo's number, when a reply cannot reach it. Texts to other countries may arrive from a
 * carrier's short code (Mexico: 76400), so the caller is told to call instead of reply (ADR 0026).
 */
export function retrySms(
  language: LanguageCode,
  report: MissionReport,
  when: string,
  callHablo?: string,
): string {
  const why = failureWords(language, report.failure);
  const call = callHablo === undefined ? undefined : displayPhone(callHablo);
  switch (language) {
    case 'en-US':
      return `Hablo: I couldn't reach ${report.targetName} yet (${why}). I'll try again ${when} and call you back with the result. ${call === undefined ? 'Reply CANCEL CALL, or a new time like "tomorrow 7".' : `To cancel or change the time, call me at ${call}.`}`;
    case 'es-MX':
      return `Hablo: todavía no pude hablar con ${report.targetName} (${why}). Lo vuelvo a intentar el ${when} y te llamo con el resultado. ${call === undefined ? 'Responde CANCELAR o una nueva hora, como «mañana 7».' : `Para cancelarla o cambiar la hora, llámame al ${call}.`}`;
    case 'pt-BR':
      return `Hablo: ainda não consegui falar com ${report.targetName} (${why}). Tento de novo ${when} e te ligo com o resultado. ${call === undefined ? 'Responda CANCELAR ou um novo horário, como «amanhã 7».' : `Para cancelar ou mudar o horário, me ligue no ${call}.`}`;
    case 'fr-FR':
      return `Hablo : je n'ai pas encore pu joindre ${report.targetName} (${why}). Je réessaie ${when} et je vous rappelle avec le résultat. ${call === undefined ? 'Répondez ANNULER ou une nouvelle heure, comme « demain 7 ».' : `Pour annuler ou changer l'heure, appelez-moi au ${call}.`}`;
  }
}

/** +19789515418 → +1 978 951 5418; other numbers as they are. */
export function displayPhone(phone: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/u.exec(phone);
  return us === null ? phone : `+1 ${us[1]} ${us[2]} ${us[3]}`;
}

/**
 * Greeting of a caller with a call still pending (ADR 0022): what is pending and when, and that they can
 * change or cancel it. A returning caller is still told Hablo remembers them (ADR 0019).
 */
export function pendingGreeting(
  language: LanguageCode,
  call: {
    readonly name: string | null;
    readonly remembers: boolean;
    readonly targetName: string;
    readonly when: string;
  },
): string {
  const first = call.name?.trim().split(/\s+/u)[0] ?? null;
  const { targetName, when, remembers } = call;
  switch (language) {
    case 'es-MX':
      return `${first === null ? 'Hola' : `Hola de nuevo, ${first}`}. Soy Hablo, tu asistente de inteligencia artificial.${remembers ? ' Recuerdo tus llamadas recientes; si prefieres que las olvide, dímelo.' : ''} Sigue pendiente tu llamada a ${targetName}: la intento el ${when}. ¿La cambio o la cancelo, o llamo a alguien más?`;
    case 'pt-BR':
      return `${first === null ? 'Olá' : `Olá de novo, ${first}`}. Sou o Hablo, seu assistente de inteligência artificial.${remembers ? ' Lembro das suas ligações recentes; se preferir que eu esqueça, é só dizer.' : ''} Sua ligação para ${targetName} continua pendente: tento de novo ${when}. Quer mudar ou cancelar, ou ligo para outra pessoa?`;
    case 'fr-FR':
      return `${first === null ? 'Bonjour' : `Re-bonjour, ${first}`}. C'est Hablo, votre assistant d'intelligence artificielle.${remembers ? ' Je me souviens de vos appels récents ; si vous préférez que je les oublie, dites-le-moi.' : ''} Votre appel à ${targetName} est toujours en attente : je réessaie ${when}. Voulez-vous le modifier ou l'annuler, ou dois-je appeler quelqu'un d'autre ?`;
    case 'en-US':
      return `${first === null ? 'Hi' : `Welcome back, ${first}`}. It's Hablo, your AI assistant.${remembers ? " I remember your recent calls; if you'd rather I forget them, just say so." : ''} Your call to ${targetName} is still pending: I'll try again ${when}. Should I change it or cancel it, or call someone else?`;
  }
}

/** What Hablo texts back when someone replies to its retry SMS (ADR 0023). */
export type SmsReply =
  | { readonly kind: 'nothing-pending' }
  | { readonly kind: 'cancelled'; readonly targetName: string }
  | { readonly kind: 'moved'; readonly targetName: string; readonly when: string }
  | { readonly kind: 'bad-time' }
  | { readonly kind: 'not-understood' };

export function smsReplyWords(language: LanguageCode, reply: SmsReply): string {
  const table: Readonly<Record<LanguageCode, (reply: SmsReply) => string>> = {
    'en-US': (r) => {
      switch (r.kind) {
        case 'nothing-pending':
          return 'Hablo: there is no pending call for this number. Call me to ask for one.';
        case 'cancelled':
          return `Hablo: done, I cancelled your call to ${r.targetName}.`;
        case 'moved':
          return `Hablo: done, I'll call ${r.targetName} ${r.when}.`;
        case 'bad-time':
          return 'Hablo: I can only call between 7 AM and 8 PM their time, within a week. Send another time.';
        case 'not-understood':
          return 'Hablo: sorry, I did not get that. Reply CANCEL CALL, or a new time like "tomorrow 7".';
      }
    },
    'es-MX': (r) => {
      switch (r.kind) {
        case 'nothing-pending':
          return 'Hablo: no tengo llamadas pendientes para este número. Llámame para pedir una.';
        case 'cancelled':
          return `Hablo: listo, cancelé tu llamada a ${r.targetName}.`;
        case 'moved':
          return `Hablo: listo, llamo a ${r.targetName} el ${r.when}.`;
        case 'bad-time':
          return 'Hablo: solo llamo de 7 a 20 h, hora de allá, y hasta dentro de una semana. Mándame otra hora.';
        case 'not-understood':
          return 'Hablo: perdón, no te entendí. Responde CANCELAR o una nueva hora, como «mañana 7».';
      }
    },
    'pt-BR': (r) => {
      switch (r.kind) {
        case 'nothing-pending':
          return 'Hablo: não há ligações pendentes para este número. Me ligue para pedir uma.';
        case 'cancelled':
          return `Hablo: pronto, cancelei sua ligação para ${r.targetName}.`;
        case 'moved':
          return `Hablo: pronto, ligo para ${r.targetName} ${r.when}.`;
        case 'bad-time':
          return 'Hablo: só ligo das 7h às 20h no horário de lá, em até uma semana. Mande outro horário.';
        case 'not-understood':
          return 'Hablo: desculpe, não entendi. Responda CANCELAR ou um novo horário, como «amanhã 7».';
      }
    },
    'fr-FR': (r) => {
      switch (r.kind) {
        case 'nothing-pending':
          return 'Hablo : aucun appel en attente pour ce numéro. Appelez-moi pour en demander un.';
        case 'cancelled':
          return `Hablo : c'est fait, j'ai annulé votre appel à ${r.targetName}.`;
        case 'moved':
          return `Hablo : c'est fait, j'appelle ${r.targetName} ${r.when}.`;
        case 'bad-time':
          return "Hablo : j'appelle seulement de 7 h à 20 h, heure locale, dans la semaine. Envoyez une autre heure.";
        case 'not-understood':
          return "Hablo : pardon, je n'ai pas compris. Répondez ANNULER ou une nouvelle heure, comme « demain 7 ».";
      }
    },
  };
  return table[language](reply);
}
