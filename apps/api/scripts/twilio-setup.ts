/**
 * Points a Twilio account at a deployed Hablo, and reports what is risky (ADR 0016, 0017).
 *
 *   pnpm twilio:setup                                   # dry run: reports, changes nothing
 *   pnpm twilio:setup --apply                           # sets the webhooks
 *   pnpm twilio:setup --base=https://hablo.example.com  # another deployment
 *
 * Reads TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER, DEMO_RECEPTIONIST_NUMBER and
 * TWILIO_TWIML_APP_SID from .env. It sets:
 *   - Hablo's number:              Voice URL → POST {base}/twilio/voice
 *   - the demo receptionist number: Voice URL → POST {base}/twilio/receptionist
 *   - the TwiML App (browser calls): Voice URL → POST {base}/twilio/voice (created if missing)
 * and reads the Voice dialing permissions of the allowed countries: high-risk ranges should be off.
 * No secret is printed.
 */
const apply = process.argv.includes('--apply');
const baseArg = process.argv.find((arg) => arg.startsWith('--base='))?.slice('--base='.length);
const envBase = process.env['PUBLIC_BASE_URL'];
const base = (
  baseArg ?? (envBase?.startsWith('https://') === true ? envBase : 'https://hablo.franciscodlx.dev')
).replace(/\/+$/u, '');

const sid = process.env['TWILIO_ACCOUNT_SID'] ?? '';
const token = process.env['TWILIO_AUTH_TOKEN'] ?? '';
if (sid === '' || token === '') {
  console.error('Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN in .env first.');
  process.exit(1);
}
const auth = `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;
const api = `https://api.twilio.com/2010-04-01/Accounts/${sid}`;

async function twilio<T>(url: string, form?: Record<string, string>): Promise<T> {
  const response = await fetch(url, {
    method: form === undefined ? 'GET' : 'POST',
    headers: {
      authorization: auth,
      ...(form === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }),
    },
    ...(form === undefined ? {} : { body: new URLSearchParams(form).toString() }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Twilio answered HTTP ${response.status} for ${new URL(url).pathname}`);
  return (await response.json()) as T;
}

interface IncomingNumber {
  readonly sid: string;
  readonly phone_number: string;
  readonly voice_url: string | null;
  readonly voice_method: string;
  readonly sms_url: string | null;
  readonly sms_method: string;
}

/** Voice webhook of a number, and its incoming-text webhook when `smsPath` is given (ADR 0023). */
async function pointNumber(
  label: string,
  phone: string | undefined,
  path: string,
  smsPath?: string,
): Promise<void> {
  if (phone === undefined || phone === '') {
    console.log(`- ${label}: not set in .env, skipped`);
    return;
  }
  const found = await twilio<{ incoming_phone_numbers: IncomingNumber[] }>(
    `${api}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(phone)}`,
  );
  const number = found.incoming_phone_numbers[0];
  if (number === undefined) {
    console.log(`✗ ${label} ${phone}: not a number of this account`);
    return;
  }
  const wanted = `${base}${path}`;
  if (number.voice_url === wanted && number.voice_method === 'POST') {
    console.log(`✓ ${label} ${phone} → POST ${wanted}`);
  } else {
    console.log(`${apply ? '→' : '!'} ${label} ${phone}: ${number.voice_url ?? '(none)'} → POST ${wanted}`);
    if (apply)
      await twilio(`${api}/IncomingPhoneNumbers/${number.sid}.json`, {
        VoiceUrl: wanted,
        VoiceMethod: 'POST',
      });
  }
  if (smsPath === undefined) return;
  const sms = `${base}${smsPath}`;
  if (number.sms_url === sms && number.sms_method === 'POST') {
    console.log(`✓ ${label} ${phone} texts → POST ${sms}`);
    return;
  }
  console.log(`${apply ? '→' : '!'} ${label} ${phone} texts: ${number.sms_url ?? '(none)'} → POST ${sms}`);
  if (apply)
    await twilio(`${api}/IncomingPhoneNumbers/${number.sid}.json`, { SmsUrl: sms, SmsMethod: 'POST' });
}

async function pointApp(): Promise<void> {
  const wanted = `${base}/twilio/voice`;
  const appSid = process.env['TWILIO_TWIML_APP_SID'] ?? '';
  if (appSid === '') {
    console.log(`${apply ? '→' : '!'} TwiML App for browser calls: none yet${apply ? ', creating' : ''}`);
    if (!apply) return;
    const created = await twilio<{ sid: string }>(`${api}/Applications.json`, {
      FriendlyName: 'Hablo web',
      VoiceUrl: wanted,
      VoiceMethod: 'POST',
    });
    console.log(`  created ${created.sid}: put it in .env as TWILIO_TWIML_APP_SID`);
    return;
  }
  const app = await twilio<{ voice_url: string | null }>(`${api}/Applications/${appSid}.json`);
  if (app.voice_url === wanted) {
    console.log(`✓ TwiML App → POST ${wanted}`);
    return;
  }
  console.log(`${apply ? '→' : '!'} TwiML App: ${app.voice_url ?? '(none)'} → POST ${wanted}`);
  if (apply) await twilio(`${api}/Applications/${appSid}.json`, { VoiceUrl: wanted, VoiceMethod: 'POST' });
}

/** Voice dialing permissions (Console → Voice → Settings → Geo permissions), read-only. */
async function geoPermissions(): Promise<void> {
  const countries: Record<string, string> = { '+1': 'US', '+52': 'MX' };
  const prefixes = (process.env['OUTBOUND_ALLOWED_PREFIXES'] ?? '+1,+52').split(',').map((p) => p.trim());
  for (const prefix of prefixes) {
    const iso = countries[prefix];
    if (iso === undefined) {
      console.log(`- dialing permissions for ${prefix}: check them in the Console`);
      continue;
    }
    const country = await twilio<{
      low_risk_numbers_enabled: boolean;
      high_risk_special_numbers_enabled: boolean;
      high_risk_tollfraud_numbers_enabled: boolean;
    }>(`https://voice.twilio.com/v1/DialingPermissions/Countries/${iso}`);
    const risky = country.high_risk_special_numbers_enabled || country.high_risk_tollfraud_numbers_enabled;
    console.log(
      `${country.low_risk_numbers_enabled && !risky ? '✓' : '!'} dialing ${iso}: regular ${country.low_risk_numbers_enabled ? 'on' : 'OFF'}, ` +
        `high-risk special ${country.high_risk_special_numbers_enabled ? 'ON (turn off)' : 'off'}, ` +
        `toll-fraud ranges ${country.high_risk_tollfraud_numbers_enabled ? 'ON (turn off)' : 'off'}`,
    );
  }
}

console.log(`Twilio → ${base}${apply ? '' : ' (dry run: add --apply to change it)'}`);
try {
  await pointNumber("Hablo's number", process.env['TWILIO_PHONE_NUMBER'], '/twilio/voice', '/twilio/sms');
  await pointNumber('Demo receptionist', process.env['DEMO_RECEPTIONIST_NUMBER'], '/twilio/receptionist');
  await pointApp();
  await geoPermissions();
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
