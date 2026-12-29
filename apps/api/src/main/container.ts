import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { pino } from 'pino';

import { CallDesk } from '../application/call-desk.js';
import { CallMe } from '../application/call-me.js';
import { ConsultBroker } from '../application/consult-broker.js';
import { LiveMissionRepository } from '../application/live-missions.js';
import { MissionDispatcher } from '../application/mission-dispatcher.js';
import { DEMO_CLINIC } from '../application/receptionist.js';
import { SmsReplies } from '../application/sms-replies.js';
import {
  type LanguageModel,
  type Logger,
  type CallRecorder,
  type Messenger,
  type MissionRepository,
  type OutboundCaller,
  type PlaceCallRequest,
} from '../application/ports.js';
import { summarizeMissions } from '../domain/insights.js';
import { isTextClient } from '../domain/phone.js';
import { LatencyWindow } from '../domain/latency.js';
import { MuseLanguageModel } from '../infrastructure/llm/muse-language-model.js';
import { RuleLanguageModel } from '../infrastructure/llm/rule-language-model.js';
import { HmacLiveAccess, MemoryLiveFeed } from '../infrastructure/live/memory-live-feed.js';
import { SqliteCallerMemory } from '../infrastructure/persistence/sqlite-caller-memory.js';
import { SqliteMissionRepository } from '../infrastructure/persistence/sqlite-mission-repository.js';
import { MEMORY_DAYS } from '../domain/caller-memory.js';
import { WebPhone } from '../infrastructure/simulation/web-phone.js';
import { TwilioVoiceTokens } from '../infrastructure/twilio/access-token.js';
import {
  type AnswerScenario,
  type SimulatedNetworkOptions,
  SimulatedPhoneNetwork,
  type SimulatedSms,
  type TranscriptLine,
} from '../infrastructure/simulation/simulated-phone-network.js';
import { MemoryTicketStore, randomIds, systemClock } from '../infrastructure/system.js';
import { TwilioCallRecorder } from '../infrastructure/twilio/twilio-call-recorder.js';
import { TwilioMessenger } from '../infrastructure/twilio/twilio-messenger.js';
import { TwilioRestCaller } from '../infrastructure/twilio/twilio-rest-caller.js';
import {
  type HttpDependencies,
  OUTBOUND_PATH,
  OUTBOUND_STATUS_PATH,
  VOICE_PATH,
} from '../presentation/http-app.js';
import { VoiceConversations } from '../presentation/web-api.js';
import { type Config } from './config.js';

export interface ContainerOverrides {
  readonly model?: LanguageModel;
  readonly wait?: (ms: number) => Promise<void>;
  /** Simulated network knobs, for the demo and the tests. */
  readonly scenario?: (request: PlaceCallRequest) => AnswerScenario;
  readonly onLine?: (request: PlaceCallRequest, line: TranscriptLine) => void;
  readonly onSms?: (sms: SimulatedSms) => void;
  /** How long a simulated callee holds while Hablo is silent. */
  readonly holdMs?: number;
  /** Stand-ins for Twilio REST in `demo`/`live` (tests): what would have left the server. */
  readonly twilioCaller?: OutboundCaller;
  readonly twilioMessenger?: Messenger;
  readonly recorder?: CallRecorder;
}

export interface Container {
  readonly http: HttpDependencies;
  readonly missions: MissionRepository;
  readonly logger: Logger;
  /**
   * Dials scheduled tries when due (ADR 0021), every RETRY_POLL_SECONDS, except while draining (the
   * next process takes them). Returns the function that stops it.
   */
  startRetrySweep(): () => void;
  close(): void;
}

/** Composition root: the only place that knows every concrete class. */
export function buildContainer(config: Config, overrides: ContainerOverrides = {}): Container {
  const logger = pino({
    level: config.LOG_LEVEL,
    redact: ['req.headers.authorization', 'req.headers["x-twilio-signature"]'],
  });
  const log: Logger = {
    info: (fields, message) => {
      logger.info(fields, message);
    },
    warn: (fields, message) => {
      logger.warn(fields, message);
    },
    error: (fields, message) => {
      logger.error(fields, message);
    },
  };

  if (config.DATABASE_PATH !== ':memory:') mkdirSync(dirname(config.DATABASE_PATH), { recursive: true });
  const feed = new MemoryLiveFeed();
  const store = new SqliteMissionRepository(config.DATABASE_PATH);
  const missions = new LiveMissionRepository(store, feed);
  // One secret signs live links and keys the caller memory; random per boot outside production.
  const secret = config.LIVE_SECRET ?? randomBytes(32).toString('hex');
  const memory = config.MEMORY_ENABLED ? new SqliteCallerMemory(config.DATABASE_PATH, secret) : undefined;
  memory?.forgetOlderThan(new Date(Date.now() - MEMORY_DAYS * 24 * 60 * 60 * 1000));
  const latency = new LatencyWindow();
  // Without a Twilio account the simulated network still signs every webhook, with a token only this
  // process knows: signatures stay enforced in the public showcase (ADR 0016).
  const authToken =
    config.TWILIO_AUTH_TOKEN ??
    (config.OUTBOUND_MODE === 'simulated' ? randomBytes(32).toString('hex') : undefined);
  const endpoint = {
    serverUrl: config.SIMULATED_NETWORK_URL ?? `http://127.0.0.1:${config.PORT}`,
    publicBaseUrl: config.PUBLIC_BASE_URL,
    ...(authToken === undefined ? {} : { authToken }),
  };
  // Calls by typing live on the simulated network in every mode that places calls (ADR 0025): their
  // consults and callbacks ring the browser, and they never cost a real call.
  const webPhone = config.OUTBOUND_MODE === 'off' ? undefined : new WebPhone(endpoint, log);

  const model =
    overrides.model ??
    (config.llm === 'muse' && config.MUSE_API_KEY !== undefined
      ? new MuseLanguageModel({
          baseUrl: config.MUSE_BASE_URL,
          apiKey: config.MUSE_API_KEY,
          model: config.MUSE_MODEL,
          reasoningEffort: config.MUSE_REASONING_EFFORT,
          maxCompletionTokens: config.MUSE_MAX_COMPLETION_TOKENS,
        })
      : new RuleLanguageModel(config.NODE_ENV === 'test' ? 0 : 40));

  // RECORD_CALLS (ADR 0027): real calls only, so only with a Twilio account in demo/live.
  const recorder =
    config.RECORD_CALLS &&
    (config.OUTBOUND_MODE === 'demo' || config.OUTBOUND_MODE === 'live') &&
    config.TWILIO_ACCOUNT_SID !== undefined &&
    config.TWILIO_AUTH_TOKEN !== undefined
      ? (overrides.recorder ??
        new TwilioCallRecorder({
          accountSid: config.TWILIO_ACCOUNT_SID,
          authToken: config.TWILIO_AUTH_TOKEN,
        }))
      : undefined;
  if (recorder !== undefined) log.warn({}, 'RECORD_CALLS is on: every real call leg is recorded');

  // The simulated network needs the desk (its callees) and the desk needs the dispatcher: bound lazily.
  let desk: CallDesk | null = null;
  const line = phoneLine(config, endpoint, log, overrides, webPhone, async (channel, request) => {
    if (desk === null) throw new Error('desk not ready');
    if (request.leg === 'mission') return desk.openLocalReceptionist(channel);
    const missionId = new URL(request.answerUrl).searchParams.get('mission') ?? '';
    const mission = await missions.findById(missionId);
    return desk.openLocalCaller(channel, mission?.requesterLanguage ?? 'en-US', mission?.requesterName);
  });
  const outboundUrl = (path: string) => (id: string, leg: string) =>
    `${config.PUBLIC_BASE_URL}${path}?mission=${encodeURIComponent(id)}&leg=${leg}`;
  const dispatcher = new MissionDispatcher({
    missions,
    caller: line.caller,
    ...(line.messenger === undefined ? {} : { messenger: line.messenger }),
    ...(memory === undefined ? {} : { memory }),
    feed,
    clock: systemClock,
    logger: log,
    settings: {
      rules: {
        mode: config.OUTBOUND_MODE,
        habloNumbers: [config.TWILIO_PHONE_NUMBER, config.DEMO_RECEPTIONIST_NUMBER].filter(
          (number): number is string => number !== undefined,
        ),
        demoNumber: config.DEMO_RECEPTIONIST_NUMBER ?? null,
        allowedPrefixes: config.OUTBOUND_ALLOWED_PREFIXES,
        dailyLimit: config.OUTBOUND_DAILY_LIMIT,
        globalDailyLimit: config.OUTBOUND_GLOBAL_DAILY_LIMIT,
        ...(config.LIVE_TRUSTED_CALLERS.length === 0 ? {} : { trustedCallers: config.LIVE_TRUSTED_CALLERS }),
        businessHours: config.OUTBOUND_BUSINESS_HOURS,
      },
      retry: config.retry,
      textRetry: config.textRetry,
      ...((config.OUTBOUND_MODE === 'demo' || config.OUTBOUND_MODE === 'live') &&
      config.TWILIO_PHONE_NUMBER !== undefined
        ? { textRepliesFrom: countryPrefix(config.TWILIO_PHONE_NUMBER) }
        : {}),
      from: config.TWILIO_PHONE_NUMBER ?? '+15550001111',
      answerUrl: outboundUrl(OUTBOUND_PATH),
      statusCallbackUrl: outboundUrl(OUTBOUND_STATUS_PATH),
      ringTimeoutSeconds: config.OUTBOUND_RING_SECONDS,
      timeLimitSeconds: config.MAX_CALL_SECONDS,
      machineDetection: config.OUTBOUND_MACHINE_DETECTION,
    },
  });
  const broker = new ConsultBroker({
    missions,
    dispatcher,
    clock: systemClock,
    logger: log,
    ...(overrides.wait === undefined ? {} : { wait: overrides.wait }),
  });
  const frontDesk = new CallDesk({
    model,
    missions,
    tickets: new MemoryTicketStore(),
    ids: randomIds,
    clock: systemClock,
    logger: log,
    maxConcurrentCalls: config.MAX_CONCURRENT_CALLS,
    dispatcher,
    broker,
    feed,
    ...(memory === undefined ? {} : { memory }),
    ...(overrides.wait === undefined ? {} : { wait: overrides.wait }),
    ...(recorder === undefined ? {} : { recorder }),
    onInterrupt: () => {
      latency.recordInterruption();
    },
    onTurn: (sample) => {
      latency.record(sample);
      log.info({ ...sample }, 'turn');
    },
  });
  desk = frontDesk;

  const habloNumbers = [config.TWILIO_PHONE_NUMBER, config.DEMO_RECEPTIONIST_NUMBER].filter(
    (number): number is string => number !== undefined,
  );
  const placesRealCalls = config.OUTBOUND_MODE === 'demo' || config.OUTBOUND_MODE === 'live';
  const callMe =
    placesRealCalls && config.CALL_ME_CODE !== undefined && config.TWILIO_PHONE_NUMBER !== undefined
      ? new CallMe({
          caller: line.caller,
          clock: systemClock,
          logger: log,
          settings: {
            accessCode: config.CALL_ME_CODE,
            from: config.TWILIO_PHONE_NUMBER,
            allowedPrefixes: config.OUTBOUND_ALLOWED_PREFIXES,
            habloNumbers,
            answerUrl: (language) => `${config.PUBLIC_BASE_URL}${VOICE_PATH}?lang=${language}`,
            statusCallbackUrl: `${config.PUBLIC_BASE_URL}${OUTBOUND_STATUS_PATH}`,
            ringTimeoutSeconds: config.OUTBOUND_RING_SECONDS,
            timeLimitSeconds: config.MAX_CALL_SECONDS,
            dailyLimit: config.CALL_ME_DAILY_LIMIT,
          },
        })
      : undefined;
  const voiceTokens =
    config.TWILIO_ACCOUNT_SID !== undefined &&
    config.TWILIO_API_KEY_SID !== undefined &&
    config.TWILIO_API_KEY_SECRET !== undefined &&
    config.TWILIO_TWIML_APP_SID !== undefined
      ? new TwilioVoiceTokens({
          accountSid: config.TWILIO_ACCOUNT_SID,
          apiKeySid: config.TWILIO_API_KEY_SID,
          apiKeySecret: config.TWILIO_API_KEY_SECRET,
          outgoingApplicationSid: config.TWILIO_TWIML_APP_SID,
        })
      : undefined;

  return {
    logger: log,
    missions,
    startRetrySweep: () => {
      const timer = setInterval(() => {
        if (frontDesk.isDraining) return;
        void dispatcher.dialDue().catch((error: unknown) => {
          log.error({ err: error instanceof Error ? error.message : String(error) }, 'retry sweep failed');
        });
      }, config.RETRY_POLL_SECONDS * 1000);
      timer.unref();
      return () => {
        clearInterval(timer);
      };
    },
    http: {
      desk: frontDesk,
      dispatcher,
      broker,
      smsReplies: new SmsReplies({ missions, model, clock: systemClock, logger: log, feed }),
      latency: () => latency.summary(),
      logger: log,
      webDist: config.WEB_DIST,
      web: {
        feed,
        access: new HmacLiveAccess(secret),
        logger: log,
        voiceConversations: new VoiceConversations(),
        callsPerIp: config.WEB_CALLS_PER_IP,
        insights: async () => ({
          missions: summarizeMissions(await missions.recent(1000)),
          calls: latency.summary(),
          server: {
            outboundMode: config.OUTBOUND_MODE,
            llm: overrides.model === undefined ? config.llm : 'rules',
            model: config.llm === 'muse' ? config.MUSE_MODEL : null,
            sms: config.SMS_ENABLED,
            memory: config.MEMORY_ENABLED,
            recording: recorder !== undefined,
            businessHours: config.OUTBOUND_BUSINESS_HOURS,
            retry: {
              maxAttempts: config.retry.maxAttempts,
              afterSeconds: config.retry.afterSeconds,
              busySeconds: config.retry.busySeconds,
            },
            maxConcurrentCalls: config.MAX_CONCURRENT_CALLS,
          },
        }),
        ...(webPhone === undefined ? {} : { textCalls: webPhone }),
        ...(voiceTokens === undefined ? {} : { voiceTokens }),
        ...(callMe === undefined ? {} : { callMe }),
        ...(config.PRESENTER_KEY === undefined ? {} : { presenterKey: config.PRESENTER_KEY }),
        ...(config.TWILIO_PHONE_NUMBER === undefined ? {} : { phoneNumber: config.TWILIO_PHONE_NUMBER }),
      },
      settings: {
        publicBaseUrl: config.PUBLIC_BASE_URL,
        authToken: authToken ?? '',
        signature: config.TWILIO_SIGNATURE,
        trustProxy: config.TRUST_PROXY,
        relay: {
          maxCallSeconds: config.MAX_CALL_SECONDS,
          setupTimeoutMs: 10_000,
          transcriptionLanguage: config.TRANSCRIPTION_LANGUAGE,
          ttsProvider: config.TTS_PROVIDER,
          voice: config.TTS_VOICE,
        },
      },
    },
    close: () => {
      memory?.close();
      store.close();
    },
  };
}

/**
 * The phone line for the configured mode (ADR 0009): Twilio REST calls and SMS in `demo`/`live`,
 * the simulated phone network otherwise. Calls by typing always take the simulated network (ADR 0025),
 * so in `demo`/`live` both run side by side. SMS can be turned off (`SMS_ENABLED=false`).
 */
function phoneLine(
  config: Config,
  endpoint: { readonly serverUrl: string; readonly publicBaseUrl: string; readonly authToken?: string },
  logger: Logger,
  overrides: ContainerOverrides,
  webPhone: WebPhone | undefined,
  openCallee: SimulatedNetworkOptions['openCallee'],
): { readonly caller: OutboundCaller; readonly messenger: Messenger | undefined } {
  const network = new SimulatedPhoneNetwork({
    ...endpoint,
    openCallee,
    ...(webPhone === undefined ? {} : { takeOver: (request, call) => webPhone.adopt(request, call) }),
    logger,
    scenario: overrides.scenario ?? busyLineOnce(),
    ...(overrides.onLine === undefined ? {} : { onLine: overrides.onLine }),
    ...(overrides.onSms === undefined ? {} : { onSms: overrides.onSms }),
    ...(overrides.holdMs === undefined ? {} : { holdMs: overrides.holdMs }),
  });
  if (
    (config.OUTBOUND_MODE === 'demo' || config.OUTBOUND_MODE === 'live') &&
    config.TWILIO_ACCOUNT_SID !== undefined &&
    config.TWILIO_AUTH_TOKEN !== undefined
  ) {
    const credentials = { accountSid: config.TWILIO_ACCOUNT_SID, authToken: config.TWILIO_AUTH_TOKEN };
    const twilio = overrides.twilioCaller ?? new TwilioRestCaller(credentials);
    return {
      caller: new TypedCallRouter(network, twilio),
      messenger: config.SMS_ENABLED
        ? (overrides.twilioMessenger ?? new TwilioMessenger(credentials))
        : undefined,
    };
  }
  return { caller: network, messenger: config.SMS_ENABLED ? network : undefined };
}

/**
 * Calls by typing take the simulated network, every other call goes out through Twilio (ADR 0025). A
 * call by typing is flagged by the dispatcher (`simulated`), or rings a typing client (consult, callback).
 */
export class TypedCallRouter implements OutboundCaller {
  constructor(
    private readonly simulated: OutboundCaller,
    private readonly twilio: OutboundCaller,
  ) {}

  placeCall(request: PlaceCallRequest): Promise<{ readonly callSid: string }> {
    const typed = request.simulated === true || isTextClient(request.to);
    return (typed ? this.simulated : this.twilio).placeCall(request);
  }
}

/** The demo clinic's busy line (simulated network): busy on the first try of each mission (ADR 0021). */
function busyLineOnce(): (request: PlaceCallRequest) => AnswerScenario {
  const tried = new Set<string>();
  return (request) => {
    if (request.leg !== 'mission' || request.to !== DEMO_CLINIC.busyLine) return 'human';
    const missionId = new URL(request.answerUrl).searchParams.get('mission') ?? '';
    if (tried.has(missionId)) return 'human';
    tried.add(missionId);
    return 'busy';
  };
}

/** The country calling code of a number, for the few Hablo is configured with (+1, +52…). */
function countryPrefix(phone: string): string {
  return phone.startsWith('+1') ? '+1' : phone.slice(0, 3);
}
