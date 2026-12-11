import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Twilio request signatures (`X-Twilio-Signature`): base64 HMAC-SHA1, keyed with the auth token, of the
 * full URL followed by every POST parameter as name+value, sorted by name.
 * https://www.twilio.com/docs/usage/webhooks/webhooks-security
 */
export function twilioSignature(
  authToken: string,
  url: string,
  params: Readonly<Record<string, string>> = {},
): string {
  const payload = Object.keys(params)
    .sort()
    .reduce((acc, name) => acc + name + (params[name] ?? ''), url);
  return createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
}

/** Constant-time check of a signature against one or more candidate URLs (e.g. wss and https forms). */
export function isValidTwilioSignature(input: {
  readonly authToken: string;
  readonly signature: string | undefined;
  readonly urls: readonly string[];
  readonly params?: Readonly<Record<string, string>>;
}): boolean {
  if (input.signature === undefined || input.signature === '' || input.authToken === '') return false;
  const received = Buffer.from(input.signature);
  return input.urls.some((url) => {
    const expected = Buffer.from(twilioSignature(input.authToken, url, input.params));
    return expected.length === received.length && timingSafeEqual(expected, received);
  });
}
