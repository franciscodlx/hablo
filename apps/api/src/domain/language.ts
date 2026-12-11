/**
 * Languages Hablo can speak on a call. Every one of them is declared as a `<Language>` in the TwiML,
 * because ConversationRelay rejects a reply in a language it has no TTS settings for (error 64106).
 */
export const SUPPORTED_LANGUAGES = ['en-US', 'es-MX', 'pt-BR', 'fr-FR'] as const;

export type LanguageCode = (typeof SUPPORTED_LANGUAGES)[number];

export const DEFAULT_LANGUAGE: LanguageCode = 'en-US';

const LANGUAGE_NAMES: Readonly<Record<LanguageCode, string>> = {
  'en-US': 'English',
  'es-MX': 'Spanish',
  'pt-BR': 'Portuguese',
  'fr-FR': 'French',
};

export function languageName(code: LanguageCode): string {
  return LANGUAGE_NAMES[code];
}

export function isSupportedLanguage(value: string): value is LanguageCode {
  return (SUPPORTED_LANGUAGES as readonly string[]).includes(value);
}

/**
 * Maps a BCP-47 tag reported by speech recognition (`es`, `es-ES`, `pt-PT`, `en-GB`…) to the closest
 * supported language, or `null` if the family is not supported.
 */
export function matchLanguage(tag: string): LanguageCode | null {
  const normalized = tag.trim();
  if (isSupportedLanguage(normalized)) return normalized;
  const family = normalized.split(/[-_]/u)[0]?.toLowerCase() ?? '';
  return SUPPORTED_LANGUAGES.find((code) => code.startsWith(`${family}-`)) ?? null;
}

/** Country calling codes whose callers most likely speak a non-English supported language. */
const LANGUAGE_BY_CALLING_CODE: readonly (readonly [string, LanguageCode])[] = [
  ['+52', 'es-MX'], // Mexico
  ['+54', 'es-MX'], // Argentina
  ['+56', 'es-MX'], // Chile
  ['+57', 'es-MX'], // Colombia
  ['+51', 'es-MX'], // Peru
  ['+34', 'es-MX'], // Spain
  ['+55', 'pt-BR'], // Brazil
  ['+351', 'pt-BR'], // Portugal
  ['+33', 'fr-FR'], // France
];

/** First guess for the greeting language, from the caller's number. Corrected as soon as they speak. */
export function guessLanguageFromNumber(phone: string): LanguageCode {
  return LANGUAGE_BY_CALLING_CODE.find(([prefix]) => phone.startsWith(prefix))?.[1] ?? DEFAULT_LANGUAGE;
}
