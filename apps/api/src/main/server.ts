import { createServer } from 'node:http';

import { attachRelay, createHttpApp, relayUrl, VOICE_PATH } from '../presentation/http-app.js';
import { ConfigError, loadConfig } from './config.js';
import { buildContainer } from './container.js';

function main(): void {
  const config = loadConfig();
  const container = buildContainer(config);
  const server = createServer(createHttpApp(container.http));
  const wss = attachRelay(server, container.http);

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

  const shutdown = (signal: string): void => {
    container.logger.info({ signal }, 'shutting down');
    for (const client of wss.clients) client.close(1001, 'server shutting down');
    server.close(() => {
      container.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

try {
  main();
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
}
