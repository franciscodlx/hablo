import { createServer } from 'node:http';

import { attachRelay, createHttpApp, relayUrl, VOICE_PATH } from '../presentation/http-app.js';
import { ConfigError, loadConfig } from './config.js';
import { buildContainer } from './container.js';

function main(): void {
  const config = loadConfig();
  const container = buildContainer(config);
  const server = createServer(createHttpApp(container.http));
  const wss = attachRelay(server, container.http);

  const stopRetries = container.startRetrySweep();

  server.listen(config.PORT, () => {
    container.logger.info(
      {
        port: config.PORT,
        llm: config.llm === 'muse' ? `muse (${config.MUSE_MODEL})` : 'rules (offline demo brain)',
        voiceWebhook: `${config.PUBLIC_BASE_URL}${VOICE_PATH}`,
        relay: relayUrl(config.PUBLIC_BASE_URL),
        signature: config.TWILIO_SIGNATURE,
      },
      'Hablo is listening',
    );
  });

  /**
   * Deploys and restarts drain first (ADR 0016): new callers hear "busy" and /healthz turns 503, the
   * calls in progress get up to DRAIN_SECONDS to end, then the relay sockets close and the store flushes.
   */
  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    stopRetries();
    container.http.desk.startDraining();
    container.logger.info(
      { signal, activeCalls: container.http.desk.activeCalls, drainSeconds: config.DRAIN_SECONDS },
      'draining',
    );
    void waitForCalls(() => container.http.desk.activeCalls, config.DRAIN_SECONDS * 1000).then((left) => {
      container.logger.info({ activeCalls: left }, 'shutting down');
      for (const client of wss.clients) client.close(1001, 'server shutting down');
      server.close(() => {
        container.close();
        process.exit(0);
      });
      server.closeAllConnections();
      setTimeout(() => process.exit(0), 5000).unref();
    });
  };
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

/** Resolves with the calls still active once none are left (checked twice, a second apart) or time is up. */
async function waitForCalls(active: () => number, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let quiet = 0;
  while (Date.now() < deadline) {
    quiet = active() === 0 ? quiet + 1 : 0;
    // A mission is dialed right after its intake ends: one quiet check is not enough.
    if (quiet >= 2) return 0;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return active();
}

process.on('unhandledRejection', (reason) => {
  console.error('unhandled rejection', reason);
});

try {
  main();
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
}
