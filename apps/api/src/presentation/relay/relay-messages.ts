import { z } from 'zod';

/**
 * ConversationRelay WebSocket protocol, as documented at
 * https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
 * Inbound messages are validated; unknown types are tolerated (Twilio adds new ones over time).
 */

const setup = z.object({
  type: z.literal('setup'),
  sessionId: z.string(),
  callSid: z.string().min(1),
  from: z.string().default(''),
  to: z.string().default(''),
  direction: z.string().optional(),
  customParameters: z.record(z.string(), z.string()).default({}),
});

const prompt = z.object({
  type: z.literal('prompt'),
  voicePrompt: z.string(),
  lang: z.string().optional(),
  last: z.boolean().default(true),
});

const interrupt = z.object({
  type: z.literal('interrupt'),
  utteranceUntilInterrupt: z.string().default(''),
  durationUntilInterruptMs: z.number().optional(),
});

const dtmf = z.object({ type: z.literal('dtmf'), digit: z.string() });
const error = z.object({ type: z.literal('error'), description: z.string().default('') });
const info = z.object({ type: z.literal('info') }).loose();

const inbound = z.discriminatedUnion('type', [setup, prompt, interrupt, dtmf, error, info]);

export type InboundMessage = z.infer<typeof inbound>;
export type SetupMessage = z.infer<typeof setup>;

export type ParseResult =
  { readonly ok: true; readonly message: InboundMessage } | { readonly ok: false; readonly reason: string };

export function parseInbound(raw: string): ParseResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'not JSON' };
  }
  const parsed = inbound.safeParse(json);
  if (parsed.success) return { ok: true, message: parsed.data };
  const type = typeof json === 'object' && json !== null && 'type' in json ? String(json.type) : 'unknown';
  return { ok: false, reason: `unsupported or invalid message (type ${type})` };
}

// --- Outbound -------------------------------------------------------------------

export type OutboundMessage =
  | { readonly type: 'text'; readonly token: string; readonly last: boolean; readonly lang?: string }
  | { readonly type: 'language'; readonly ttsLanguage: string; readonly transcriptionLanguage?: string }
  | { readonly type: 'sendDigits'; readonly digits: string }
  | { readonly type: 'end'; readonly handoffData: string };
