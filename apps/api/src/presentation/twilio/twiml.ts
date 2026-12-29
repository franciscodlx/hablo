import { type AnswerPlan } from '../../application/call-desk.js';
import { SUPPORTED_LANGUAGES } from '../../domain/language.js';

export interface RelayTwimlSettings {
  /** wss URL of the relay endpoint. */
  readonly relayUrl: string;
  /** URL Twilio requests when the ConversationRelay session ends. */
  readonly actionUrl: string;
  /** `multi`: speech recognition detects the caller's language on every utterance (ADR 0007). */
  readonly transcriptionLanguage: 'multi' | 'fixed';
  readonly ttsProvider: string | undefined;
  readonly voice: string | undefined;
}

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function attributes(values: Readonly<Record<string, string | undefined>>): string {
  return Object.entries(values)
    .filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== '')
    .map(([name, value]) => ` ${name}="${escapeXml(value)}"`)
    .join('');
}

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8"?>';

/** TwiML that answers an incoming call according to the desk's plan. */
export function answerTwiml(plan: AnswerPlan, settings: RelayTwimlSettings): string {
  if (plan.kind === 'hangup') return hangupTwiml();
  if (plan.kind === 'busy' || plan.kind === 'message') {
    return `${XML_HEADER}<Response><Say language="${plan.language}">${escapeXml(plan.message)}</Say><Hangup/></Response>`;
  }
  const relay = attributes({
    url: settings.relayUrl,
    welcomeGreeting: plan.greeting ?? undefined,
    welcomeGreetingInterruptible: plan.toCaller === true ? 'none' : 'speech',
    interruptSensitivity: plan.toCaller === true ? 'low' : undefined,
    language: plan.language,
    ttsLanguage: plan.language,
    transcriptionLanguage: settings.transcriptionLanguage === 'multi' ? 'multi' : plan.language,
    ttsProvider: settings.ttsProvider,
    voice: settings.voice,
    interruptible: 'any',
    dtmfDetection: 'true',
  });
  // Every language Hablo may answer in needs TTS settings, or a reply in it fails (error 64106).
  const languages = SUPPORTED_LANGUAGES.map((code) => `<Language${attributes({ code })}/>`).join('');
  return (
    `${XML_HEADER}<Response><Connect${attributes({ action: settings.actionUrl })}>` +
    `<ConversationRelay${relay}>${languages}<Parameter name="ticket" value="${escapeXml(plan.ticket)}"/></ConversationRelay>` +
    `</Connect></Response>`
  );
}

export function hangupTwiml(): string {
  return `${XML_HEADER}<Response><Hangup/></Response>`;
}

/** Answer to an incoming text (ADR 0023): one message back, or an empty response for none. */
export function messageTwiml(text: string | null): string {
  return text === null
    ? `${XML_HEADER}<Response/>`
    : `${XML_HEADER}<Response><Message>${escapeXml(text)}</Message></Response>`;
}
