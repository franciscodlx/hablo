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
}

const PHRASES: Readonly<Record<LanguageCode, Phrases>> = {
  'en-US': {
    greeting:
      "Hi, I'm Hablo, an AI assistant. Tell me who you need me to call and what for, and I'll make the call for you. You can speak any language.",
    didNotCatch: "Sorry, I didn't catch that. Could you say it again?",
    technicalProblem: "Sorry, I'm having a technical problem. Please give me a moment and say that again.",
    busy: 'Hablo is helping other callers right now. Please call again in a few minutes. Goodbye.',
    timeUp: "We've reached the time limit for this call. Your request is saved. Goodbye.",
  },
  'es-MX': {
    greeting:
      'Hola, soy Hablo, un asistente de inteligencia artificial. Dime a quién necesitas que llame y para qué, y yo hago la llamada por ti. Puedes hablarme en cualquier idioma.',
    didNotCatch: 'Perdón, no te entendí. ¿Me lo repites?',
    technicalProblem: 'Perdón, tengo un problema técnico. Dame un momento y repítemelo, por favor.',
    busy: 'Hablo está atendiendo otras llamadas en este momento. Llama de nuevo en unos minutos. Hasta luego.',
    timeUp: 'Llegamos al límite de tiempo de esta llamada. Tu solicitud quedó guardada. Hasta luego.',
  },
  'pt-BR': {
    greeting:
      'Olá, eu sou o Hablo, um assistente de inteligência artificial. Diga para quem você precisa que eu ligue e por quê, e eu faço a ligação por você. Pode falar em qualquer idioma.',
    didNotCatch: 'Desculpe, não entendi. Pode repetir?',
    technicalProblem: 'Desculpe, estou com um problema técnico. Me dê um momento e repita, por favor.',
    busy: 'O Hablo está atendendo outras pessoas agora. Ligue de novo em alguns minutos. Tchau.',
    timeUp: 'Chegamos ao limite de tempo desta ligação. Seu pedido foi salvo. Tchau.',
  },
  'fr-FR': {
    greeting:
      "Bonjour, je suis Hablo, un assistant d'intelligence artificielle. Dites-moi qui je dois appeler et pourquoi, et je passe l'appel pour vous. Vous pouvez parler dans n'importe quelle langue.",
    didNotCatch: "Pardon, je n'ai pas compris. Pouvez-vous répéter ?",
    technicalProblem:
      "Pardon, j'ai un problème technique. Laissez-moi un instant et répétez, s'il vous plaît.",
    busy: "Hablo aide d'autres personnes en ce moment. Rappelez dans quelques minutes. Au revoir.",
    timeUp: "Nous avons atteint la durée maximale de l'appel. Votre demande est enregistrée. Au revoir.",
  },
};

export function phrasesFor(language: LanguageCode): Phrases {
  return PHRASES[language];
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
