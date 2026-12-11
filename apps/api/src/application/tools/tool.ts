import { type ToolCall } from '../../domain/conversation.js';
import { type LanguageCode } from '../../domain/language.js';
import { type ToolSpec } from '../ports.js';

/** What a tool knows about the call it runs in. */
export interface ToolContext {
  readonly callSid: string;
  readonly callerPhone: string;
  readonly language: LanguageCode;
  /** How many times the caller has spoken so far: guards actions that need a fresh "yes" (ADR 0005). */
  readonly callerTurns: number;
}

/** Side effects on the call itself, applied by the session after the tool runs. */
export interface ToolEffects {
  readonly switchLanguage?: LanguageCode;
  /** End the call once the current reply has been spoken. */
  readonly endCall?: string;
  /** Play DTMF tones on the line (phone menus, ADR 0013). */
  readonly sendDigits?: string;
  /** Staying silent is the right answer this turn (pressing keys, waiting on hold or for the caller). */
  readonly quiet?: boolean;
}

export interface ToolOutcome {
  /** Text the model reads as the tool result. */
  readonly content: string;
  readonly effects?: ToolEffects;
}

export interface Tool {
  readonly spec: ToolSpec;
  run(args: Readonly<Record<string, unknown>>, context: ToolContext): Promise<ToolOutcome>;
}

/** The tools of one call. Unknown tools and tool failures become results the model can recover from. */
export class ToolBox {
  private readonly byName: ReadonlyMap<string, Tool>;

  constructor(tools: readonly Tool[]) {
    this.byName = new Map(tools.map((tool) => [tool.spec.name, tool]));
  }

  get specs(): readonly ToolSpec[] {
    return [...this.byName.values()].map((tool) => tool.spec);
  }

  async run(call: ToolCall, context: ToolContext): Promise<ToolOutcome> {
    const tool = this.byName.get(call.name);
    if (tool === undefined) return { content: `Error: there is no tool named ${call.name}.` };
    try {
      return await tool.run(call.arguments, context);
    } catch (error) {
      return { content: `Error: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
}
