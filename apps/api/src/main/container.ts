import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { pino } from 'pino';

import { CallDesk } from '../application/call-desk.js';
import { type LanguageModel, type Logger, type MissionRepository } from '../application/ports.js';
import { LatencyWindow } from '../domain/latency.js';
import { MuseLanguageModel } from '../infrastructure/llm/muse-language-model.js';
import { RuleLanguageModel } from '../infrastructure/llm/rule-language-model.js';
import { SqliteMissionRepository } from '../infrastructure/persistence/sqlite-mission-repository.js';
import { MemoryTicketStore, randomIds, systemClock } from '../infrastructure/system.js';
import { type HttpDependencies } from '../presentation/http-app.js';
import { type Config } from './config.js';

export interface Container {
  readonly http: HttpDependencies;
  readonly missions: MissionRepository;
  readonly logger: Logger;
  close(): void;
}

/** Composition root: the only place that knows every concrete class. */
export function buildContainer(
  config: Config,
  overrides: { readonly model?: LanguageModel; readonly wait?: (ms: number) => Promise<void> } = {},
): Container {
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

  const desk = new CallDesk({
    model,
    missions,
    tickets: new MemoryTicketStore(),
    ids: randomIds,
    clock: systemClock,
    logger: log,
    maxConcurrentCalls: config.MAX_CONCURRENT_CALLS,
    ...(overrides.wait === undefined ? {} : { wait: overrides.wait }),
    onTurn: (sample) => {
      latency.record(sample);
      log.info({ ...sample }, 'turn');
    },
  });

  return {
    logger: log,
    missions,
    http: {
      desk,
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
