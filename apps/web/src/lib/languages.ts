import { type LanguageCode } from './live';

export const LANGUAGE_LABELS: Readonly<Record<LanguageCode, { name: string; native: string }>> = {
  'en-US': { name: 'English', native: 'English' },
  'es-MX': { name: 'Spanish', native: 'Español' },
  'pt-BR': { name: 'Portuguese', native: 'Português' },
  'fr-FR': { name: 'French', native: 'Français' },
};

/** A first sentence to try, per language, shown as a hint. */
export const EXAMPLES: Readonly<Record<LanguageCode, string>> = {
  'en-US': "Hi, I'm Ana Ruiz. Please call Sunrise Clinic at +1 415 555 0134 to book a check-up next week.",
  'es-MX':
    'Hola, soy Ana Ruiz. Llama a la clínica Sunrise al +1 415 555 0134, hablan inglés. Quiero una cita para un chequeo la próxima semana.',
  'pt-BR': 'Olá, sou a Ana Ruiz. Ligue para a clínica Sunrise no +1 415 555 0134 para marcar uma consulta.',
  'fr-FR': 'Bonjour, je suis Ana Ruiz. Appelez la clinique Sunrise au +1 415 555 0134 pour un rendez-vous.',
};
