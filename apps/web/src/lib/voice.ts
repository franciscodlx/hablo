import type { Call, Device } from '@twilio/voice-sdk';

import { api } from '../api';
import { type LanguageCode } from './live';

export interface VoiceSession {
  readonly identity: string;
  readonly watchKey: string;
  readonly device: Device;
}

/**
 * A real phone call from the browser (Twilio Voice JS SDK, ADR 0015). The device stays registered, so
 * Hablo's consult and callback legs ring this tab.
 */
export async function startVoiceCall(
  language: LanguageCode,
  onIncoming: (call: Call) => void,
): Promise<{ readonly session: VoiceSession; readonly call: Call }> {
  const { Device: DeviceClass } = await import('@twilio/voice-sdk');
  const { token, identity, watchKey } = await api.voiceToken();
  const device = new DeviceClass(token, { closeProtection: true });
  device.on('incoming', onIncoming);
  await device.register();
  const call = await device.connect({ params: { lang: language } });
  return { session: { identity, watchKey, device }, call };
}

/** The conversation the voice call started, once Hablo's webhook has seen it. */
export async function waitForConversation(
  session: VoiceSession,
  timeoutMs = 20_000,
): Promise<{ conversationId: string; liveKey: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await api.voiceConversation(session.identity, session.watchKey);
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  }
}
