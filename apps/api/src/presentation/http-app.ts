import { existsSync } from 'node:fs';
import { type IncomingMessage, type Server } from 'node:http';
import { join, resolve } from 'node:path';
import { type Duplex } from 'node:stream';

import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { WebSocketServer } from 'ws';

import { type AnswerPlan, type CallDesk } from '../application/call-desk.js';
import { type ConsultBroker } from '../application/consult-broker.js';
import { type MissionDispatcher } from '../application/mission-dispatcher.js';
import { type SmsReplies } from '../application/sms-replies.js';
import { type OutboundLeg } from '../application/ports.js';
import { type Logger } from '../application/ports.js';
import { type LatencySummary } from '../domain/latency.js';
import { maskPhone } from '../domain/phone.js';
import { handleRelayConnection, type RelayConnectionSettings } from './relay/relay-connection.js';
import { registerWebApi, type WebApiDependencies } from './web-api.js';
import { isValidTwilioSignature } from '../shared/twilio-signature.js';
import { answerTwiml, hangupTwiml, messageTwiml, type RelayTwimlSettings } from './twilio/twiml.js';

export interface HttpSettings {
  /** Public https origin Twilio reaches, without trailing slash. */
  readonly publicBaseUrl: string;
  readonly authToken: string;
  /** `off` only for local development: every Twilio request must be signed in production (ADR 0006). */
  readonly signature: 'enforce' | 'off';
  /** Express `trust proxy` (client IPs for rate limits behind Docker and Cloudflare Tunnel). */
  readonly trustProxy?: string;
  readonly relay: RelayConnectionSettings & Pick<RelayTwimlSettings, 'ttsProvider' | 'voice'>;
}

export interface HttpDependencies {
  readonly desk: CallDesk;
  readonly dispatcher: MissionDispatcher;
  readonly broker: ConsultBroker;
  /** Replies to Hablo's texts (ADR 0023). Absent: incoming texts get no answer. */
  readonly smsReplies?: SmsReplies;
  readonly latency: () => LatencySummary;
  /** The browser-facing API and live view (ADR 0014, 0015). */
  readonly web?: WebApiDependencies;
  /** Built web app to serve (apps/web/dist), if present. */
  readonly webDist?: string;
  readonly logger: Logger;
  readonly settings: HttpSettings;
}

export const RELAY_PATH = '/relay';
export const VOICE_PATH = '/twilio/voice';
export const VOICE_ENDED_PATH = '/twilio/voice/ended';
export const OUTBOUND_PATH = '/twilio/outbound';
export const OUTBOUND_STATUS_PATH = '/twilio/outbound/status';
export const RECEPTIONIST_PATH = '/twilio/receptionist';
export const SMS_PATH = '/twilio/sms';

export function relayUrl(publicBaseUrl: string): string {
  return `${publicBaseUrl.replace(/^http/u, 'ws')}${RELAY_PATH}`;
}

export function createHttpApp(deps: HttpDependencies): Express {
  const { desk, logger, settings } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', settings.trustProxy ?? 'loopback');
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          // The Voice JS SDK signals and streams media through Twilio.
          connectSrc: ["'self'", 'https://*.twilio.com', 'wss://*.twilio.com'],
          mediaSrc: ["'self'", 'blob:', 'https://*.twilio.com'],
          imgSrc: ["'self'", 'data:'],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
    }),
  );
  app.use(express.urlencoded({ extended: false, limit: '32kb' }));

  /** Rejects webhook requests that Twilio did not sign with this account's auth token. */
  const twilioOnly = (req: Request, res: Response, next: NextFunction): void => {
    if (settings.signature === 'off') {
      next();
      return;
    }
    const valid = isValidTwilioSignature({
      authToken: settings.authToken,
      signature: req.header('x-twilio-signature'),
      urls: [`${settings.publicBaseUrl}${req.originalUrl}`],
      params: formParams(req.body),
    });
    if (!valid) {
      logger.warn({ path: req.path }, 'rejected unsigned Twilio request');
      res.status(403).type('text/plain').send('Invalid Twilio signature');
      return;
    }
    next();
  };

  // 503 while draining, so a proxy or orchestrator stops sending new work (ADR 0016).
  app.get('/healthz', (_req, res) => {
    res
      .status(desk.isDraining ? 503 : 200)
      .json({ status: desk.isDraining ? 'draining' : 'ok', activeCalls: desk.activeCalls });
  });

  app.get('/api/stats', (_req, res) => {
    res.json({ activeCalls: desk.activeCalls, latency: deps.latency() });
  });

  const twiml = (plan: AnswerPlan): string =>
    answerTwiml(plan, {
      relayUrl: relayUrl(settings.publicBaseUrl),
      actionUrl: `${settings.publicBaseUrl}${VOICE_ENDED_PATH}`,
      transcriptionLanguage: settings.relay.transcriptionLanguage,
      ttsProvider: settings.relay.ttsProvider,
      voice: settings.relay.voice,
    });

  /** Someone calls Hablo. */
  app.post(VOICE_PATH, twilioOnly, async (req, res) => {
    const params = formParams(req.body);
    const callSid = params['CallSid'] ?? '';
    const from = params['From'] ?? '';
    if (callSid === '') {
      res.status(400).type('text/plain').send('CallSid is required');
      return;
    }
    const language =
      params['lang'] ?? (typeof req.query['lang'] === 'string' ? req.query['lang'] : undefined);
    const plan = await desk.answer({
      callSid,
      from,
      ...(params['To'] === undefined ? {} : { to: params['To'] }),
      ...(params['Direction'] === undefined ? {} : { direction: params['Direction'] }),
      ...(language === undefined ? {} : { language }),
      ...(params['StirVerstat'] === undefined ? {} : { stirVerstat: params['StirVerstat'] }),
    });
    deps.web?.voiceConversations.record(from, callSid);
    logger.info({ callSid, from: maskPhone(from), plan: plan.kind }, 'incoming call');
    res.type('text/xml').send(twiml(plan));
  });

  /** One of Hablo's outbound calls was answered: the target, or the caller for a consult/callback. */
  app.post(OUTBOUND_PATH, twilioOnly, async (req, res) => {
    const params = formParams(req.body);
    const { missionId, leg } = outboundQuery(req.query);
    const callSid = params['CallSid'] ?? '';
    if (callSid === '' || missionId === '' || leg === null) {
      res.status(400).type('text/plain').send('CallSid, mission and a valid leg are required');
      return;
    }
    const plan = await desk.answerOutbound({ callSid, missionId, leg, answeredBy: params['AnsweredBy'] });
    logger.info(
      { callSid, missionId, leg, plan: plan.kind, answeredBy: params['AnsweredBy'] },
      'outbound call answered',
    );
    res.type('text/xml').send(twiml(plan));
  });

  /** Final status of an outbound call: busy, no-answer, failed, completed… */
  app.post(OUTBOUND_STATUS_PATH, twilioOnly, async (req, res) => {
    const params = formParams(req.body);
    const { missionId, leg } = outboundQuery(req.query);
    const status = params['CallStatus'] ?? '';
    if (missionId !== '' && leg !== null) {
      if (leg === 'consult' && FINAL_STATUSES.has(status))
        await deps.broker.unreachable(missionId, params['CallSid']);
      else await deps.dispatcher.onCallStatus(missionId, leg, status, params['CallSid']);
    }
    res.status(204).end();
  });

  /** Someone texted Hablo's number, usually a reply to a retry SMS (ADR 0023). */
  app.post(SMS_PATH, twilioOnly, async (req, res) => {
    const params = formParams(req.body);
    const from = params['From'] ?? '';
    const reply =
      from === '' || deps.smsReplies === undefined
        ? null
        : await deps.smsReplies.receive({ from, to: params['To'] ?? '', body: params['Body'] ?? '' });
    res.type('text/xml').send(messageTwiml(reply));
  });

  /** The demo receptionist's own number (ADR 0010). */
  app.post(RECEPTIONIST_PATH, twilioOnly, (req, res) => {
    const params = formParams(req.body);
    const callSid = params['CallSid'] ?? '';
    if (callSid === '') {
      res.status(400).type('text/plain').send('CallSid is required');
      return;
    }
    res.type('text/xml').send(twiml(desk.answerReceptionist({ callSid, from: params['From'] ?? '' })));
  });

  app.post(VOICE_ENDED_PATH, twilioOnly, (req, res) => {
    const params = formParams(req.body);
    logger.info(
      {
        callSid: params['CallSid'],
        sessionStatus: params['SessionStatus'],
        handoff: params['HandoffData'],
        errorCode: params['ErrorCode'],
      },
      'relay session ended',
    );
    res.type('text/xml').send(hangupTwiml());
  });

  if (deps.web !== undefined) registerWebApi(app, deps.web);
  serveWebApp(app, deps.webDist);
  return app;
}

/** Serves the built web app, with the SPA fallback for its client-side routes. */
function serveWebApp(app: Express, webDist: string | undefined): void {
  if (webDist === undefined) return;
  const root = resolve(webDist);
  if (!existsSync(join(root, 'index.html'))) return;
  app.use(express.static(root, { index: false, maxAge: '1h' }));
  app.get(/^\/(?!api\/|twilio\/|healthz).*/u, (_req, res) => {
    res.sendFile(join(root, 'index.html'));
  });
}

/**
 * Accepts ConversationRelay WebSockets on `/relay`. The handshake must carry a valid
 * `X-Twilio-Signature` (over the wss URL, no parameters) unless signatures are off; the session is then
 * bound to its call by the single-use ticket (ADR 0006).
 */
export function attachRelay(server: Server, deps: HttpDependencies): WebSocketServer {
  const { settings, logger } = deps;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const wssUrl = relayUrl(settings.publicBaseUrl);
  const candidates = [wssUrl, wssUrl.replace(/^ws/u, 'http')];

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path !== RELAY_PATH) {
      reject(socket, 404, 'Not Found');
      return;
    }
    if (settings.signature === 'enforce') {
      const header = req.headers['x-twilio-signature'];
      const signature = Array.isArray(header) ? header[0] : header;
      if (!isValidTwilioSignature({ authToken: settings.authToken, signature, urls: candidates })) {
        // Host and path as received, to pin the URL Twilio signs behind proxies (ADR 0016).
        logger.warn(
          { host: req.headers.host, path: req.url, signed: signature !== undefined, expected: wssUrl },
          'rejected relay handshake',
        );
        reject(socket, 403, 'Forbidden');
        return;
      }
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      handleRelayConnection(ws, { desk: deps.desk, logger, settings: settings.relay });
    });
  });
  return wss;
}

const LEGS: readonly OutboundLeg[] = ['mission', 'consult', 'callback'];
const FINAL_STATUSES = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);

/** `?mission=…&leg=…` of outbound webhooks; `leg` defaults to `mission`. */
function outboundQuery(query: Request['query']): { missionId: string; leg: OutboundLeg | null } {
  const missionId = typeof query['mission'] === 'string' ? query['mission'] : '';
  const raw = typeof query['leg'] === 'string' ? query['leg'] : 'mission';
  return { missionId, leg: LEGS.find((leg) => leg === raw) ?? null };
}

function reject(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function formParams(body: unknown): Record<string, string> {
  if (typeof body !== 'object' || body === null) return {};
  const params: Record<string, string> = {};
  for (const [name, value] of Object.entries(body)) if (typeof value === 'string') params[name] = value;
  return params;
}
