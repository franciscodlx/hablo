import { randomBytes } from 'node:crypto';

import express, { type Express, type Request, type Response } from 'express';
import { z } from 'zod';

import { type CallMe } from '../application/call-me.js';
import { type LiveAccess, type LiveEvent, type LiveFeedReader } from '../application/live.js';
import { type Logger } from '../application/ports.js';
import { type TextCalls, type VoiceTokens } from '../application/web-ports.js';
import { type MissionInsights } from '../domain/insights.js';
import { isSupportedLanguage, SUPPORTED_LANGUAGES } from '../domain/language.js';
import { type LatencySummary } from '../domain/latency.js';
import { SlidingWindowLimiter } from '../domain/rate-limit.js';

export interface WebApiDependencies {
  readonly feed: LiveFeedReader;
  readonly access: LiveAccess;
  readonly logger: Logger;
  /** Text calls from the browser (simulated phone network only). */
  readonly textCalls?: TextCalls;
  /** Voice JS SDK tokens (Twilio API key + TwiML App configured). */
  readonly voiceTokens?: VoiceTokens;
  readonly callMe?: CallMe;
  /** Lets the presenter watch the latest conversation (recording the demo video). */
  readonly presenterKey?: string;
  /** Hablo's public number, shown on the page. */
  readonly phoneNumber?: string;
  /** Aggregates for the presenter (ADR 0020): counts and latencies, nothing personal. */
  readonly insights?: () => Promise<{
    readonly missions: MissionInsights;
    readonly calls: LatencySummary;
    /** How this server runs (ADR 0024): for the presenter's preflight before recording. No secrets. */
    readonly server?: ServerInfo;
  }>;
  /** Browser identity → its latest conversation, filled by the voice webhook. */
  readonly voiceConversations: VoiceConversations;
  /** Calls one IP may start (text calls, voice tokens) per 10 minutes. Default 5. */
  readonly callsPerIp?: number;
  readonly now?: () => number;
}

/** How a server runs, for `pnpm preflight` (ADR 0024). Settings only: never a secret or a number. */
export interface ServerInfo {
  readonly outboundMode: 'off' | 'simulated' | 'demo' | 'live';
  readonly llm: 'muse' | 'rules';
  readonly model: string | null;
  readonly sms: boolean;
  readonly memory: boolean;
  /** RECORD_CALLS (ADR 0027). */
  readonly recording: boolean;
  readonly businessHours: boolean;
  readonly retry: {
    readonly maxAttempts: number;
    readonly afterSeconds: number;
    readonly busySeconds: number;
  };
  readonly maxConcurrentCalls: number;
}

/** Remembers which conversation each browser identity started (Voice JS SDK calls). */
export class VoiceConversations {
  private readonly byIdentity = new Map<string, string>();

  record(from: string, callSid: string): void {
    if (!from.startsWith('client:hablo-web-')) return;
    this.byIdentity.set(from.slice('client:'.length), callSid);
    if (this.byIdentity.size > 5000) this.byIdentity.delete(this.byIdentity.keys().next().value ?? '');
  }

  latest(identity: string): string | null {
    return this.byIdentity.get(identity) ?? null;
  }
}

const MINUTE = 60_000;
const languageSchema = z
  .string()
  .default('en-US')
  .refine(isSupportedLanguage, { error: 'unsupported language' });

/**
 * The browser-facing API (ADR 0014, 0015): configuration, text calls, Voice JS SDK tokens, "call me"
 * and the live view over Server-Sent Events. Every endpoint that costs money is rate limited per IP.
 */
export function registerWebApi(app: Express, deps: WebApiDependencies): void {
  const now = deps.now ?? Date.now;
  const startLimit = new SlidingWindowLimiter(deps.callsPerIp ?? 5, 10 * MINUTE);
  const lineLimit = new SlidingWindowLimiter(60, MINUTE);
  const tokenLimit = new SlidingWindowLimiter(10, 10 * MINUTE);
  const json = express.json({ limit: '8kb' });
  const ip = (req: Request): string => req.ip ?? 'unknown';
  const tooMany = (res: Response): void => {
    res.status(429).json({ error: 'too-many-requests' });
  };

  app.get('/api/config', (_req, res) => {
    res.json({
      phoneNumber: deps.phoneNumber ?? null,
      languages: SUPPORTED_LANGUAGES,
      textCalls: deps.textCalls !== undefined,
      voice: deps.voiceTokens !== undefined,
      callMe: deps.callMe?.enabled === true,
    });
  });

  // --- Text calls -------------------------------------------------------------------

  app.post('/api/text-calls', json, async (req, res) => {
    if (deps.textCalls === undefined) {
      res.status(404).json({ error: 'text-calls-disabled' });
      return;
    }
    if (!startLimit.allow(ip(req), now())) {
      tooMany(res);
      return;
    }
    const parsed = z
      .object({
        language: languageSchema,
        /** Call Hablo again as the same web client, about an earlier conversation (ADR 0022). */
        continueFrom: z
          .object({ conversationId: z.string().min(1).max(64), key: z.string().min(1).max(200) })
          .optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'bad-language' });
      return;
    }
    const earlier = parsed.data.continueFrom;
    if (earlier !== undefined && !deps.access.canWatch(earlier.conversationId, earlier.key)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    try {
      const { clientId, callSid } = await deps.textCalls.start(parsed.data.language, earlier?.conversationId);
      res
        .status(201)
        .json({ clientId, callSid, conversationId: callSid, liveKey: deps.access.keyFor(callSid) });
    } catch (error) {
      deps.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'text call not started',
      );
      res.status(503).json({ error: 'busy' });
    }
  });

  const lineAction =
    (action: 'say' | 'press' | 'hangup') =>
    (req: Request<{ clientId: string; callSid: string }>, res: Response): void => {
      if (deps.textCalls === undefined) {
        res.status(404).json({ error: 'text-calls-disabled' });
        return;
      }
      if (!lineLimit.allow(ip(req), now())) {
        tooMany(res);
        return;
      }
      const { clientId, callSid } = req.params;
      const body: unknown = req.body ?? {};
      let done: boolean;
      if (action === 'say') {
        const parsed = z.object({ text: z.string().trim().min(1).max(500) }).safeParse(body);
        if (!parsed.success) {
          res.status(400).json({ error: 'bad-text' });
          return;
        }
        done = deps.textCalls.say(clientId, callSid, parsed.data.text);
      } else if (action === 'press') {
        const parsed = z.object({ digits: z.string().regex(/^[0-9*#]{1,20}$/u) }).safeParse(body);
        if (!parsed.success) {
          res.status(400).json({ error: 'bad-digits' });
          return;
        }
        done = deps.textCalls.press(clientId, callSid, parsed.data.digits);
      } else {
        done = deps.textCalls.hangUp(clientId, callSid);
      }
      res.status(done ? 202 : 404).json(done ? { ok: true } : { error: 'no-such-line' });
    };
  app.post('/api/text-calls/:clientId/lines/:callSid/say', json, lineAction('say'));
  app.post('/api/text-calls/:clientId/lines/:callSid/press', json, lineAction('press'));
  app.post('/api/text-calls/:clientId/lines/:callSid/hangup', json, lineAction('hangup'));

  // --- Voice JS SDK --------------------------------------------------------------------

  app.post('/api/voice-token', (req, res) => {
    if (deps.voiceTokens === undefined) {
      res.status(404).json({ error: 'voice-disabled' });
      return;
    }
    if (!tokenLimit.allow(ip(req), now())) {
      tooMany(res);
      return;
    }
    const identity = `hablo-web-${randomBytes(6).toString('hex')}`;
    const { token, expiresInSeconds } = deps.voiceTokens.issue(identity);
    res.json({ token, identity, expiresInSeconds, watchKey: deps.access.keyFor(`identity:${identity}`) });
  });

  /** The conversation a browser identity started, with its watch key. */
  app.get('/api/voice-calls/:identity', (req, res) => {
    const { identity } = req.params;
    const key = typeof req.query['key'] === 'string' ? req.query['key'] : '';
    if (!deps.access.canWatch(`identity:${identity}`, key)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    const conversationId = deps.voiceConversations.latest(identity);
    if (conversationId === null) {
      res.status(404).json({ error: 'no-call-yet' });
      return;
    }
    res.json({ conversationId, liveKey: deps.access.keyFor(conversationId) });
  });

  // --- Call me ------------------------------------------------------------------------

  app.post('/api/call-me', json, async (req, res) => {
    if (deps.callMe?.enabled !== true) {
      res.status(404).json({ error: 'disabled' });
      return;
    }
    const parsed = z
      .object({ phone: z.string().max(32), language: languageSchema, code: z.string().max(64) })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'bad-request' });
      return;
    }
    const result = await deps.callMe.request({ ...parsed.data, ip: ip(req) });
    if (result.ok) {
      res.status(201).json({ conversationId: result.callSid, liveKey: deps.access.keyFor(result.callSid) });
      return;
    }
    const status = {
      disabled: 404,
      'bad-code': 403,
      'bad-number': 400,
      'not-allowed': 400,
      'too-many': 429,
      failed: 502,
    };
    res.status(status[result.reason]).json({ error: result.reason });
  });

  // --- Live view (ADR 0014) ----------------------------------------------------------------

  app.get('/api/insights', async (req, res) => {
    const key = typeof req.query['presenter'] === 'string' ? req.query['presenter'] : '';
    if (deps.presenterKey === undefined || key !== deps.presenterKey || deps.insights === undefined) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    res.json(await deps.insights());
  });

  app.get('/api/live/latest', (req, res) => {
    const key = typeof req.query['presenter'] === 'string' ? req.query['presenter'] : '';
    if (deps.presenterKey === undefined || key !== deps.presenterKey) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    const conversationId = deps.feed.latest();
    res.json(
      conversationId === null
        ? { conversationId: null }
        : { conversationId, liveKey: deps.access.keyFor(conversationId) },
    );
  });

  app.get('/api/live/:conversationId/events', (req, res) => {
    const { conversationId } = req.params;
    const key = typeof req.query['key'] === 'string' ? req.query['key'] : '';
    if (!deps.access.canWatch(conversationId, key)) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: LiveEvent): void => {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    for (const event of deps.feed.history(conversationId)) send(event);
    res.write('event: ready\ndata: {}\n\n');
    const unsubscribe = deps.feed.subscribe(conversationId, send);
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });
}
