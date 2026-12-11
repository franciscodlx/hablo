/**
 * `pnpm demo`: the whole Hablo flow in text, through the real server and the simulated phone network.
 *   1. Ana calls Hablo in Spanish and asks it to book a check-up at an English-speaking clinic.
 *   2. She hangs up. Hablo calls the clinic: presses 1 in the phone menu, talks to the receptionist.
 *   3. The clinic needs Ana's date of birth: Hablo puts them on hold and calls Ana on another line.
 *   4. Back on the clinic line with the answer, Hablo books the slot and reports the outcome.
 *   5. Hablo texts Ana the result and calls her back, in Spanish.
 * Uses Muse when MUSE_API_KEY is set (every agent), otherwise the offline rule brain.
 */
import { startLocalServer } from './lib/local-server.js';
import { SimulatedCall } from './lib/twilio-simulator.js';

const CALLER = '+525512345678';
const lines = [
  'Hola, soy Ana Ruiz. Necesito que llames a la clínica del doctor Lee al +1 415 555 0134, hablan inglés. Quiero una cita para un chequeo la próxima semana, de preferencia en la mañana.',
  'Sí, por favor.',
  'No, eso es todo, gracias.',
];

const LEG_LABEL: Record<string, string> = {
  mission: '☎️  Hablo → clinic',
  consult: '❓ Hablo → Ana (consult)',
  callback: '📲 Hablo → Ana (callback)',
};
let currentLeg = '';

const useMuse = (process.env['MUSE_API_KEY'] ?? '').trim() !== '' && process.env['LLM_PROVIDER'] !== 'rules';
const server = await startLocalServer({
  env: useMuse
    ? {
        LLM_PROVIDER: 'muse',
        MUSE_API_KEY: process.env['MUSE_API_KEY'],
        ...(process.env['MUSE_MODEL'] === undefined ? {} : { MUSE_MODEL: process.env['MUSE_MODEL'] }),
      }
    : {},
  onLine: (request, line) => {
    if (currentLeg !== request.leg) {
      currentLeg = request.leg;
      console.log(`\n${LEG_LABEL[request.leg]}`);
    }
    const who = line.speaker === 'hablo' ? '🤖 Hablo' : request.leg === 'mission' ? '🏥 Clinic' : '👩 Ana';
    console.log(`   ${who}: ${line.text}`);
  },
  onSms: (sms) => {
    console.log(`\n💬 SMS to ${sms.to}: ${sms.body}`);
  },
});

const brain = server.config.llm === 'muse' ? `Muse (${server.config.MUSE_MODEL})` : 'offline rules';
console.log(`\nHablo demo · brain: ${brain} · phone network: simulated\n`);

try {
  // 1. The intake call.
  const { call, twiml } = await SimulatedCall.dial({
    serverUrl: server.url,
    authToken: server.authToken,
    from: CALLER,
    onToken: (token) => process.stdout.write(token),
  });
  console.log(`📞 ${CALLER} (Ana) calls Hablo`);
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
  console.log('📞 Ana hangs up.');

  // 2–5 run on their own: wait until the mission is over, Ana was told, and every line is free.
  const deadline = Date.now() + 180_000;
  const busy = async (): Promise<boolean> => {
    const [mission] = await server.container.missions.recent(1);
    return mission?.notifiedAt === null || server.container.http.desk.activeCalls > 0;
  };
  await new Promise((resolve) => setTimeout(resolve, 300));
  while ((await busy()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  await new Promise((resolve) => setTimeout(resolve, 300));

  const [mission] = await server.container.missions.recent(1);
  console.log(`\n🗂  Mission ${mission?.id ?? '?'}: ${mission?.status ?? 'none'}`);
  if (mission?.outcome) console.log(`   ${mission.outcome.status}: ${mission.outcome.summary}`);
  for (const consult of mission?.consults ?? [])
    console.log(`   asked Ana: ${consult.question} → ${consult.answer ?? consult.status}`);
  if (mission?.failure) console.log(`   failure: ${mission.failure}`);
  console.log('\n📈 Latency:', JSON.stringify(server.container.http.latency()));
} finally {
  await server.close();
}
