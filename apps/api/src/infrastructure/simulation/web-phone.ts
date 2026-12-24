import { randomBytes } from 'node:crypto';

import { type Logger, type PlaceCallRequest } from '../../application/ports.js';
import { type TextCalls, webClientAddress } from '../../application/web-ports.js';
import { type LanguageCode } from '../../domain/language.js';
import { SimulatedCall, type SimulatorEndpoint } from './simulated-call.js';

type WebLeg = 'intake' | 'consult' | 'callback';

interface Client {
  readonly language: LanguageCode;
  readonly lines: Map<string, SimulatedCall>;
  readonly createdAt: number;
}

const PICK_UP: Readonly<Record<LanguageCode, string>> = {
  'en-US': 'Hello?',
  'es-MX': '¿Bueno?',
  'pt-BR': 'Alô?',
  'fr-FR': 'Allô ?',
};

/**
 * Phone calls in text from the browser (ADR 0015, 0025). Each web client is a `client:hablo-text-…` address on
 * the simulated phone network: it dials Hablo (intake) through the real webhook and relay socket, and
 * Hablo's consult and callback legs ring the same client, so the person in the browser answers them.
 * Replies reach the page through the live feed, not through this class.
 */
export class WebPhone implements TextCalls {
  private readonly clients = new Map<string, Client>();
  /** Conversation (intake CallSid) → the client that started it, to call again as the same caller. */
  private readonly starters = new Map<string, string>();

  constructor(
    private readonly endpoint: SimulatorEndpoint,
    private readonly logger: Logger,
    private readonly maxClients = 50,
  ) {}

  async start(
    language: LanguageCode,
    continueFrom?: string,
  ): Promise<{ readonly clientId: string; readonly callSid: string }> {
    this.forgetIdle();
    const again = continueFrom === undefined ? undefined : this.starters.get(continueFrom);
    if (continueFrom !== undefined && again === undefined) throw new Error('unknown conversation');
    if (again === undefined && this.clients.size >= this.maxClients) throw new Error('too many web clients');
    const clientId = again ?? `hablo-text-${randomBytes(6).toString('hex')}`;
    const client: Client = { language, lines: new Map(), createdAt: Date.now() };
    // Lines of the earlier call stay with the client: its callback may still ring.
    const previous = this.clients.get(clientId);
    if (previous === undefined) this.clients.set(clientId, client);
    else this.clients.set(clientId, { ...client, lines: previous.lines });
    const { call } = await SimulatedCall.dial({
      ...this.endpoint,
      from: webClientAddress(clientId),
      params: { lang: language },
    });
    this.track(this.clients.get(clientId) ?? client, call);
    this.starters.set(call.callSid, clientId);
    if (this.starters.size > 5000) this.starters.delete(this.starters.keys().next().value ?? '');
    return { clientId, callSid: call.callSid };
  }

  /** Whether an outbound call is addressed to one of the web clients. */
  owns(address: string): boolean {
    return this.clientOf(address) !== null;
  }

  /** A consult or callback leg reached a web client: the person in the browser takes it. */
  adopt(request: PlaceCallRequest, call: SimulatedCall): Promise<void> | null {
    const client = this.clientOf(request.to);
    if (client === null || !isWebLeg(request.leg)) return null;
    this.track(client, call);
    // Picking up: Hablo waits for the first words on outbound legs (ADR 0009).
    void call.say(PICK_UP[client.language], client.language).catch(() => undefined);
    return call.closed;
  }

  say(clientId: string, callSid: string, text: string): boolean {
    const call = this.line(clientId, callSid);
    if (call === null) return false;
    void call.say(text, this.clients.get(clientId)?.language).catch(() => undefined);
    return true;
  }

  press(clientId: string, callSid: string, digits: string): boolean {
    const call = this.line(clientId, callSid);
    if (call === null) return false;
    void call.press(digits)?.catch(() => undefined);
    return true;
  }

  hangUp(clientId: string, callSid: string): boolean {
    const call = this.line(clientId, callSid);
    if (call === null) return false;
    void call.hangUp();
    return true;
  }

  private track(client: Client, call: SimulatedCall): void {
    client.lines.set(call.callSid, call);
    void call.closed.then(() => client.lines.delete(call.callSid));
  }

  private line(clientId: string, callSid: string): SimulatedCall | null {
    return this.clients.get(clientId)?.lines.get(callSid) ?? null;
  }

  private clientOf(address: string): Client | null {
    if (!address.startsWith('client:')) return null;
    return this.clients.get(address.slice('client:'.length)) ?? null;
  }

  /** Clients with no line for an hour are forgotten. */
  private forgetIdle(): void {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [id, client] of this.clients) {
      if (client.lines.size === 0 && client.createdAt < cutoff) {
        this.clients.delete(id);
        this.logger.info({ clientId: id }, 'web client forgotten');
      }
    }
  }
}

function isWebLeg(leg: PlaceCallRequest['leg']): leg is WebLeg {
  return leg === 'consult' || leg === 'callback';
}
