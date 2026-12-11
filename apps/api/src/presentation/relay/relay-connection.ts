import { type WebSocket } from 'ws';

import { type CallDesk } from '../../application/call-desk.js';
import { type CallSession } from '../../application/call-session.js';
import { type CallChannel, type Logger } from '../../application/ports.js';
import { type LanguageCode } from '../../domain/language.js';
import { maskPhone } from '../../domain/phone.js';
import {
  type InboundMessage,
  type OutboundMessage,
  parseInbound,
  type SetupMessage,
} from './relay-messages.js';

export interface RelayConnectionSettings {
  readonly maxCallSeconds: number;
  readonly setupTimeoutMs: number;
  /** In `multi` mode a language switch changes only TTS: recognition keeps detecting (ADR 0007). */
  readonly transcriptionLanguage: 'multi' | 'fixed';
}

/** Close codes: 1008 = policy violation (bad ticket, no setup), 1011 = server error. */
const POLICY_VIOLATION = 1008;

/** Sends what the session says to ConversationRelay over the socket. */
export class WebSocketCallChannel implements CallChannel {
  constructor(
    private readonly socket: WebSocket,
    private readonly transcriptionLanguage: 'multi' | 'fixed',
  ) {}

  speak(token: string, options: { readonly last: boolean; readonly language: LanguageCode }): void {
    this.send({ type: 'text', token, last: options.last, lang: options.language });
  }

  sendDigits(digits: string): void {
    this.send({ type: 'sendDigits', digits });
  }

  switchLanguage(language: LanguageCode): void {
    this.send(
      this.transcriptionLanguage === 'multi'
        ? { type: 'language', ttsLanguage: language }
        : { type: 'language', ttsLanguage: language, transcriptionLanguage: language },
    );
  }

  end(handoff: Readonly<Record<string, unknown>>): void {
    this.send({ type: 'end', handoffData: JSON.stringify(handoff) });
  }

  private send(message: OutboundMessage): void {
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify(message));
  }
}

/**
 * One ConversationRelay WebSocket. Waits for `setup`, opens the call session through the desk, then
 * feeds it caller events. Events are not awaited one by one: an `interrupt` must reach the session
 * while a reply is still streaming.
 */
export function handleRelayConnection(
  socket: WebSocket,
  deps: { readonly desk: CallDesk; readonly logger: Logger; readonly settings: RelayConnectionSettings },
): void {
  const { desk, logger, settings } = deps;
  let session: CallSession | null = null;
  let callSid: string | null = null;
  let callTimer: NodeJS.Timeout | undefined;

  const setupTimer = setTimeout(() => {
    logger.warn({}, 'relay closed: no setup message');
    socket.close(POLICY_VIOLATION, 'setup expected');
  }, settings.setupTimeoutMs);

  const run = (label: string, work: Promise<void>): void => {
    work.catch((error: unknown) => {
      logger.error(
        { callSid, err: error instanceof Error ? error.message : String(error) },
        `${label} failed`,
      );
    });
  };

  /** Caller events that arrive while the session is being opened are replayed once it is ready. */
  let opening = false;
  let closed = false;
  const pending: InboundMessage[] = [];

  const dispatch = (message: InboundMessage): void => {
    if (session === null) return;
    switch (message.type) {
      case 'prompt':
        if (message.last) run('prompt', session.onCallerSpeech(message.voicePrompt, message.lang));
        return;
      case 'interrupt':
        run('interrupt', session.onInterrupt(message.utteranceUntilInterrupt));
        return;
      case 'dtmf':
        run('dtmf', session.onDigit(message.digit));
        return;
      case 'error':
        logger.warn({ callSid, description: message.description }, 'relay reported an error');
        return;
      case 'setup':
      case 'info':
        return;
    }
  };

  const release = (sid: string, active: CallSession): void => {
    run(
      'close',
      active.close().then(async () => {
        await desk.release(sid);
      }),
    );
    logger.info({ callSid: sid }, 'call ended');
  };

  const open = async (setup: SetupMessage): Promise<void> => {
    const opened = await desk.open(
      { callSid: setup.callSid, from: setup.from, ticket: setup.customParameters['ticket'] },
      new WebSocketCallChannel(socket, settings.transcriptionLanguage),
    );
    opening = false;
    if (!opened.ok) {
      socket.close(POLICY_VIOLATION, opened.reason);
      return;
    }
    session = opened.session;
    callSid = setup.callSid;
    if (closed) {
      release(setup.callSid, opened.session);
      return;
    }
    const active = opened.session;
    callTimer = setTimeout(() => {
      run('expire', active.expire());
    }, settings.maxCallSeconds * 1000);
    logger.info(
      {
        callSid,
        from: maskPhone(setup.from),
        purpose: opened.purpose.kind,
        language: active.currentLanguage,
      },
      'call started',
    );
    for (const message of pending.splice(0)) dispatch(message);
  };

  socket.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
    const raw = Array.isArray(data)
      ? Buffer.concat(data).toString('utf8')
      : Buffer.from(data as ArrayBuffer).toString('utf8');
    const parsed = parseInbound(raw);
    if (!parsed.ok) {
      logger.warn({ callSid, reason: parsed.reason }, 'relay message ignored');
      return;
    }
    const message = parsed.message;
    if (session !== null) {
      dispatch(message);
    } else if (opening) {
      pending.push(message);
    } else if (message.type === 'setup') {
      clearTimeout(setupTimer);
      opening = true;
      run('open', open(message));
    }
  });

  socket.on('close', () => {
    closed = true;
    clearTimeout(setupTimer);
    clearTimeout(callTimer);
    if (session !== null && callSid !== null) release(callSid, session);
  });

  socket.on('error', (error) => {
    logger.warn({ callSid, err: error.message }, 'relay socket error');
  });
}
