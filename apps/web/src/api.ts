import { type LanguageCode } from './lib/live';

/** The only place the web app talks to the server (ESLint forbids fetch in pages and components). */

export interface ServerConfig {
  readonly phoneNumber: string | null;
  readonly languages: readonly LanguageCode[];
  readonly textCalls: boolean;
  readonly voice: boolean;
  readonly callMe: boolean;
}

/** Aggregates for the presenter (ADR 0020): counts and latencies only. */
export interface Insights {
  readonly missions: {
    readonly missions: number;
    readonly byStatus: Readonly<Record<string, number>>;
    readonly outcomes: Readonly<Record<string, number>>;
    readonly successRate: number | null;
    readonly languagePairs: readonly { readonly pair: string; readonly count: number }[];
    readonly failures: readonly { readonly reason: string; readonly count: number }[];
    readonly consults: { readonly asked: number; readonly answered: number };
    readonly remembered: number;
    /** ADR 0021. Absent from servers before it. */
    readonly retries?: { readonly retried: number; readonly reachedLater: number; readonly waiting: number };
  };
  readonly calls: {
    readonly turns: number;
    readonly firstTokenP50Ms: number | null;
    readonly firstTokenP95Ms: number | null;
    readonly interruptions: number;
  };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${status} ${code}`);
    this.name = 'ApiError';
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'application/json');
  const response = await fetch(path, { ...init, headers });
  const body = (await response.json().catch(() => ({}))) as { error?: string } & T;
  if (!response.ok) throw new ApiError(response.status, body.error ?? 'error');
  return body;
}

const post = <T>(path: string, body: unknown = {}): Promise<T> =>
  call<T>(path, { method: 'POST', body: JSON.stringify(body) });

export const api = {
  config: () => call<ServerConfig>('/api/config'),

  /** `continueFrom`: call Hablo again as the same caller, about an earlier conversation (ADR 0022). */
  startTextCall: (language: LanguageCode, continueFrom?: { conversationId: string; key: string }) =>
    post<{ clientId: string; callSid: string; conversationId: string; liveKey: string }>('/api/text-calls', {
      language,
      ...(continueFrom === undefined ? {} : { continueFrom }),
    }),
  say: (clientId: string, callSid: string, text: string) =>
    post<{ ok: true }>(`/api/text-calls/${clientId}/lines/${callSid}/say`, { text }),
  press: (clientId: string, callSid: string, digits: string) =>
    post<{ ok: true }>(`/api/text-calls/${clientId}/lines/${callSid}/press`, { digits }),
  hangUp: (clientId: string, callSid: string) =>
    post<{ ok: true }>(`/api/text-calls/${clientId}/lines/${callSid}/hangup`),

  voiceToken: () => post<{ token: string; identity: string; watchKey: string }>('/api/voice-token'),
  voiceConversation: (identity: string, key: string) =>
    call<{ conversationId: string; liveKey: string }>(
      `/api/voice-calls/${identity}?key=${encodeURIComponent(key)}`,
    ),

  callMe: (phone: string, language: LanguageCode, code: string) =>
    post<{ conversationId: string; liveKey: string }>('/api/call-me', { phone, language, code }),

  latest: (presenterKey: string) =>
    call<{ conversationId: string | null; liveKey?: string }>(
      `/api/live/latest?presenter=${encodeURIComponent(presenterKey)}`,
    ),

  insights: (presenterKey: string) =>
    call<Insights>(`/api/insights?presenter=${encodeURIComponent(presenterKey)}`),

  liveUrl: (conversationId: string, key: string) =>
    `/api/live/${conversationId}/events?key=${encodeURIComponent(key)}`,
};
