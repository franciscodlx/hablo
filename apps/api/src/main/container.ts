import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { pino } from 'pino';

import { CallDesk } from '../application/call-desk.js';
import { MissionDispatcher } from '../application/mission-dispatcher.js';
import {
  type LanguageModel,
  type Logger,
  type MissionRepository,
  type OutboundCaller,
} from '../application/ports.js';
import { LatencyWindow } from '../domain/latency.js';
import { MuseLanguageModel } from '../infrastructure/llm/muse-language-model.js';
import { RuleLanguageModel } from '../infrastructure/llm/rule-language-model.js';
import { SqliteMissionRepository } from '../infrastructure/persistence/sqlite-mission-repository.js';
import {
  type AnswerScenario,
  SimulatedPhoneNetwork,
  type TranscriptLine,
} from '../infrastructure/simulation/simulated-phone-network.js';
import { MemoryTicketStore, randomIds, systemClock } from '../infrastructure/system.js';
import { TwilioRestCaller } from '../infrastructure/twilio/twilio-rest-caller.js';
import { type HttpDependencies, OUTBOUND_PATH, OUTBOUND_STATUS_PATH } from '../presentation/http-app.js';
import { type Config } from './config.js';

export interface ContainerOverrides {
  readonly model?: LanguageModel;
  readonly wait?: (ms: number) => Promise<void>;
  /** Simulated network knobs, for the demo and the tests. */
  readonly scenario?: (to: string) => AnswerScenario;
  readonly onLine?: (callSid: string, line: TranscriptLine) => void;
}

export interface Container {
  readonly http: HttpDependencies;
  readonly missions: MissionRepository;
  readonly logger: Logger;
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
  const missions = new SqliteMissionRepository(config.DATABASE_PATH);
  const latency = new LatencyWindow();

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

  // The simulated network needs the desk (its callee) and the desk needs the dispatcher: bound lazily.
  let desk: CallDesk | null = null;
  const caller = outboundCaller(config, log, overrides, (channel) => {
    if (desk === null) throw new Error('desk not ready');
    return desk.openLocalReceptionist(channel);
  });
  const dispatcher = new MissionDispatcher({
    missions,
    caller,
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
      },
      from: config.TWILIO_PHONE_NUMBER ?? '+15550001111',
      answerUrl: (id) => `${config.PUBLIC_BASE_URL}${OUTBOUND_PATH}?mission=${encodeURIComponent(id)}`,
      statusCallbackUrl: (id) =>
        `${config.PUBLIC_BASE_URL}${OUTBOUND_STATUS_PATH}?mission=${encodeURIComponent(id)}`,
      ringTimeoutSeconds: config.OUTBOUND_RING_SECONDS,
      timeLimitSeconds: config.MAX_CALL_SECONDS,
      machineDetection: config.OUTBOUND_MACHINE_DETECTION,
    },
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
    ...(overrides.wait === undefined ? {} : { wait: overrides.wait }),
    onTurn: (sample) => {
      latency.record(sample);
      log.info({ ...sample }, 'turn');
    },
  });
  desk = frontDesk;

  return {
    logger: log,
    missions,
    http: {
      desk: frontDesk,
      dispatcher,
      latency: () => latency.summary(),
      logger: log,
      settings: {
        publicBaseUrl: config.PUBLIC_BASE_URL,
        authToken: config.TWILIO_AUTH_TOKEN ?? '',
        signature: config.TWILIO_SIGNATURE,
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
      missions.close();
    },
  };
}

/** The outbound phone line for the configured mode (ADR 0009). */
function outboundCaller(
  config: Config,
  logger: Logger,
  overrides: ContainerOverrides,
  openCallee: ConstructorParameters<typeof SimulatedPhoneNetwork>[0]['openCallee'],
): OutboundCaller {
  if (
    (config.OUTBOUND_MODE === 'demo' || config.OUTBOUND_MODE === 'live') &&
    config.TWILIO_ACCOUNT_SID !== undefined &&
    config.TWILIO_AUTH_TOKEN !== undefined
  ) {
    return new TwilioRestCaller({
      accountSid: config.TWILIO_ACCOUNT_SID,
      authToken: config.TWILIO_AUTH_TOKEN,
    });
  }
  return new SimulatedPhoneNetwork({
    serverUrl: config.SIMULATED_NETWORK_URL ?? `http://127.0.0.1:${config.PORT}`,
    publicBaseUrl: config.PUBLIC_BASE_URL,
    ...(config.TWILIO_AUTH_TOKEN === undefined ? {} : { authToken: config.TWILIO_AUTH_TOKEN }),
    openCallee,
    logger,
    ...(overrides.scenario === undefined ? {} : { scenario: overrides.scenario }),
    ...(overrides.onLine === undefined ? {} : { onLine: overrides.onLine }),
  });
}
