/**
 * `pnpm demo`: the whole Hablo flow in text, through the real server.
 *   1. Ana calls Hablo in Spanish and asks it to book a check-up at an English-speaking clinic.
 *   2. She hangs up; Hablo dials the clinic (simulated phone network) and talks to its receptionist.
 *   3. The mission ends with an outcome.
 * Uses Muse when MUSE_API_KEY is set (both agents), otherwise the offline rule brain.
 */
import { startLocalServer } from './lib/local-server.js';
import { SimulatedCall } from './lib/twilio-simulator.js';

const CALLER = '+525512345678';
const lines = [
  'Hola, soy Ana Ruiz. Necesito que llames a la clínica del doctor Lee al +1 415 555 0134, hablan inglés. Quiero una cita para un chequeo la próxima semana, de preferencia en la mañana.',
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
  onLine: (_callSid, line) => {
    console.log(line.speaker === 'hablo' ? `   🤖 Hablo: ${line.text}` : `   🏥 Clinic: ${line.text}`);
  },
});

const brain = server.config.llm === 'muse' ? `Muse (${server.config.MUSE_MODEL})` : 'offline rules';
console.log(`\nHablo demo · brain: ${brain} · outbound: simulated phone network\n`);

try {
  // 1. The intake call.
  const { call, twiml } = await SimulatedCall.dial({
    serverUrl: server.url,
    authToken: server.authToken,
    from: CALLER,
    onToken: (token) => process.stdout.write(token),
  });
  console.log(`☎️  ${CALLER} calls Hablo`);
  console.log(`🤖 ${twiml.greeting}\n`);
  for (const line of lines) {
    if (call.ended !== null) break;
    console.log(`👩 ${line}`);
    process.stdout.write('🤖 ');
    const reply = await call.say(line, 'es-MX');
    console.log(`\n   ⏱  first token ${reply.firstTokenMs ?? '–'} ms\n`);
  }
  await call.whenEnded();
  await call.closed;
  console.log('📞 Ana hangs up. Hablo dials the clinic…\n');

  // 2. The outbound call runs on its own; wait for the mission to finish.
  const deadline = Date.now() + 120_000;
  let [mission] = await server.container.missions.recent(1);
  while (
    mission !== undefined &&
    ['confirmed', 'calling'].includes(mission.status) &&
    Date.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    [mission] = await server.container.missions.recent(1);
  }

  while (server.container.http.desk.activeCalls > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // 3. The result.
  console.log(`\n🗂  Mission ${mission?.id ?? '?'}: ${mission?.status ?? 'none'}`);
  if (mission?.outcome) console.log(`   ${mission.outcome.status}: ${mission.outcome.summary}`);
  if (mission?.failure) console.log(`   failure: ${mission.failure}`);
  console.log('\n📈 Latency:', JSON.stringify(server.container.http.latency()));
} finally {
  await server.close();
}
