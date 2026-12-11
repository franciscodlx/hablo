import { z } from 'zod';

import { isSupportedLanguage, languageName, SUPPORTED_LANGUAGES } from '../../domain/language.js';
import { type Tool, type ToolOutcome } from './tool.js';

export const languageSchema = z.string().refine(isSupportedLanguage, {
  error: `language must be one of ${SUPPORTED_LANGUAGES.join(', ')}`,
});

const setLanguageSchema = z.object({ language: languageSchema });
const endCallSchema = z.object({ reason: z.string().default('completed') });

/** Switch the call's language (speech recognition and voice). */
export function setLanguageTool(): Tool {
  return {
    spec: {
      name: 'set_language',
      description:
        'Switch the language you speak and listen in, when the other person speaks or asks for another language.',
      inputSchema: {
        type: 'object',
        properties: { language: { type: 'string', enum: [...SUPPORTED_LANGUAGES] } },
        required: ['language'],
      },
    },
    run(args): Promise<ToolOutcome> {
      const parsed = setLanguageSchema.safeParse(args);
      if (!parsed.success)
        return Promise.resolve({ content: `Error: ${parsed.error.issues[0]?.message ?? 'invalid'}` });
      const language = parsed.data.language;
      return Promise.resolve({
        content: `Now speaking ${languageName(language)}. Continue in ${languageName(language)}.`,
        effects: { switchLanguage: language },
      });
    },
  };
}

/** Hang up once the current reply (the goodbye) has been spoken. */
export function endCallTool(): Tool {
  return {
    spec: {
      name: 'end_call',
      description:
        'Hang up after your current reply. Use it once you said goodbye, or if the other person asks to hang up.',
      inputSchema: {
        type: 'object',
        properties: { reason: { type: 'string', description: 'Why the call ends, e.g. completed.' } },
      },
    },
    run(args): Promise<ToolOutcome> {
      const parsed = endCallSchema.safeParse(args);
      const reason = parsed.success ? parsed.data.reason : 'completed';
      return Promise.resolve({
        content: 'The call will end after your reply. Say a short goodbye.',
        effects: { endCall: reason },
      });
    },
  };
}
