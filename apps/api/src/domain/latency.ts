/** Nearest-rank percentile of a sample, or `null` for an empty sample. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(Math.max(rank, 1), sorted.length) - 1] ?? null;
}

export interface LatencySummary {
  readonly turns: number;
  readonly firstTokenP50Ms: number | null;
  readonly firstTokenP95Ms: number | null;
  readonly turnP50Ms: number | null;
  readonly turnP95Ms: number | null;
  /** Times callers spoke over Hablo (barge-in), since the server started. */
  readonly interruptions: number;
}

/**
 * Sliding window of turn latencies. `firstToken` is what the caller feels: from the end of their speech
 * (ConversationRelay's final `prompt`) to the first token we hand to text-to-speech.
 */
export class LatencyWindow {
  private readonly firstToken: number[] = [];
  private readonly total: number[] = [];
  private interrupted = 0;

  constructor(private readonly size = 500) {}

  record(sample: { readonly firstTokenMs: number | null; readonly turnMs: number }): void {
    if (sample.firstTokenMs !== null) push(this.firstToken, Math.round(sample.firstTokenMs), this.size);
    push(this.total, Math.round(sample.turnMs), this.size);
  }

  recordInterruption(): void {
    this.interrupted += 1;
  }

  summary(): LatencySummary {
    return {
      turns: this.total.length,
      firstTokenP50Ms: percentile(this.firstToken, 50),
      firstTokenP95Ms: percentile(this.firstToken, 95),
      turnP50Ms: percentile(this.total, 50),
      turnP95Ms: percentile(this.total, 95),
      interruptions: this.interrupted,
    };
  }
}

function push(values: number[], value: number, size: number): void {
  values.push(value);
  if (values.length > size) values.shift();
}
