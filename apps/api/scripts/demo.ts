/**
 * `pnpm demo`: one full intake call, in Spanish, against the real server and the Twilio simulator.
 * Uses Muse when MUSE_API_KEY is set (LLM_PROVIDER=auto), otherwise the offline rule brain.
 */
import { startLocalServer } from './lib/local-server.js';
import { SimulatedCall } from './lib/twilio-simulator.js';

const CALLER = '+525512345678';
const lines = [
  'Hola, necesito que llames a la clínica del doctor Lee al +1 415 555 0134, hablan inglés. Quiero una cita para un chequeo la próxima semana, solo en las mañanas.',
  'Sí, por favor.',
  'No, eso es todo, gracias.',
];

const useMuse = (process.env['MUSE_API_KEY'] ?? '').trim() !== '' && process.env['LLM_PROVIDER'] !== 'rules';
const server = await startLocalServer({
  env: useMuse
    ? {
        LLM_PROVIDER: 'muse',
        MUSE_API_KEY: process.env['MUSE_API_KEY'],
        ...(process.env['MUSE_MODEL'] === undefined ? {} : { MUSE_MODEL: process.env['MUSE_MODEL'] }),
      }
    : {},
});

console.log(
  `\nHablo demo · brain: ${server.config.llm === 'muse' ? `Muse (${server.config.MUSE_MODEL})` : 'offline rules'}\n`,
);

try {
  const { call, twiml } = await SimulatedCall.dial({
    serverUrl: server.url,
    authToken: server.authToken,
    from: CALLER,
    onToken: (token) => process.stdout.write(token),
  });
  console.log(`☎️  ${CALLER} calls Hablo (greeting in ${twiml.language})`);
  console.log(`🤖 ${twiml.greeting}\n`);

  for (const line of lines) {
    if (call.ended !== null) break;
    console.log(`🧑 ${line}`);
    process.stdout.write('🤖 ');
    const reply = await call.say(line, 'es-MX');
    console.log(`\n   ⏱  first token ${reply.firstTokenMs ?? '–'} ms\n`);
  }

  const ended = await call.whenEnded();
  const [mission] = await server.container.missions.recent(1);
  console.log(ended === null ? '📞 call still open' : `📞 Hablo hung up (${JSON.stringify(ended)})`);
  console.log('\n🗂  Mission saved:', JSON.stringify(mission, null, 2));
  console.log('\n📈 Latency:', JSON.stringify(server.container.http.latency()));
  await call.hangUp();
} finally {
  await server.close();
}
