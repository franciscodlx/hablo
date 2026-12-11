import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';

import { type Config, loadConfig } from '../../src/main/config.js';
import { buildContainer, type Container, type ContainerOverrides } from '../../src/main/container.js';
import { attachRelay, createHttpApp } from '../../src/presentation/http-app.js';

export interface LocalServer {
  readonly url: string;
  readonly authToken: string;
  readonly container: Container;
  readonly config: Config;
  close(): Promise<void>;
}

/**
 * Starts the real server (same container, same routes) on a free port with an in-memory database,
 * for the demo and the integration tests. Requests must be signed, exactly like in production.
 */
export async function startLocalServer(
  options: { readonly env?: NodeJS.ProcessEnv } & ContainerOverrides = {},
): Promise<LocalServer> {
  const authToken = 'local-auth-token';
  const server: Server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_PATH: ':memory:',
    LLM_PROVIDER: 'rules',
    ...options.env,
    PUBLIC_BASE_URL: url,
    SIMULATED_NETWORK_URL: url,
    TWILIO_AUTH_TOKEN: authToken,
    TWILIO_SIGNATURE: 'enforce',
  });
  const { env: _env, ...overrides } = options;
  const container = buildContainer(config, overrides);
  server.on('request', createHttpApp(container.http));
  const wss = attachRelay(server, container.http);
  const stopRetries = container.startRetrySweep();

  return {
    url,
    authToken,
    container,
    config,
    close: async () => {
      stopRetries();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
      container.close();
    },
  };
}
