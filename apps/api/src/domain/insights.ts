import { type Mission, type MissionStatus, type OutcomeStatus } from './mission.js';

/**
 * What the missions say in aggregate (ADR 0020): how often Hablo gets the job done, for which
 * languages, and why calls fail. No phone numbers, names or transcripts: counts only.
 */
export interface MissionInsights {
  readonly missions: number;
  readonly byStatus: Readonly<Record<MissionStatus, number>>;
  readonly outcomes: Readonly<Record<OutcomeStatus, number>>;
  /** Achieved outcomes over missions that were dialed and ended; `null` before the first one. */
  readonly successRate: number | null;
  /** "es-MX → en-US", most frequent first. */
  readonly languagePairs: readonly { readonly pair: string; readonly count: number }[];
  readonly failures: readonly { readonly reason: string; readonly count: number }[];
  readonly consults: { readonly asked: number; readonly answered: number };
  readonly remembered: number;
  /** Missions that needed more than one try, and how many of them got through in the end (ADR 0021). */
  readonly retries: { readonly retried: number; readonly reachedLater: number; readonly waiting: number };
}

export function summarizeMissions(missions: readonly Mission[]): MissionInsights {
  const byStatus: Record<MissionStatus, number> = {
    draft: 0,
    confirmed: 0,
    scheduled: 0,
    calling: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  };
  const outcomes: Record<OutcomeStatus, number> = {
    achieved: 0,
    partial: 0,
    not_achieved: 0,
    needs_caller: 0,
  };
  const pairs = new Map<string, number>();
  const failures = new Map<string, number>();
  let asked = 0;
  let answered = 0;
  for (const mission of missions) {
    byStatus[mission.status] += 1;
    if (mission.outcome !== null) outcomes[mission.outcome.status] += 1;
    if (mission.attempts > 0) {
      const pair = `${mission.requesterLanguage} → ${mission.targetLanguage}`;
      pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
    }
    if (mission.status === 'failed' && mission.failure !== null) {
      // "blocked: country not allowed" counts as "blocked".
      const reason = mission.failure.split(':')[0] ?? mission.failure;
      failures.set(reason, (failures.get(reason) ?? 0) + 1);
    }
    asked += mission.consults.length;
    answered += mission.consults.filter((consult) => consult.status === 'answered').length;
  }
  const ended = byStatus.completed + byStatus.failed;
  return {
    missions: missions.length,
    byStatus,
    outcomes,
    successRate: ended === 0 ? null : Math.round((outcomes.achieved / ended) * 100) / 100,
    languagePairs: ranked(pairs).map(([pair, count]) => ({ pair, count })),
    failures: ranked(failures).map(([reason, count]) => ({ reason, count })),
    consults: { asked, answered },
    remembered: missions.filter((mission) => mission.rememberCaller === true).length,
    retries: {
      retried: missions.filter((mission) => mission.attempts > 1).length,
      reachedLater: missions.filter((mission) => mission.attempts > 1 && mission.status === 'completed')
        .length,
      waiting: byStatus.scheduled,
    },
  };
}

function ranked(counts: ReadonlyMap<string, number>): [string, number][] {
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
