import { useEffect, useState } from 'react';

import { api, type Insights } from '../api';
import { LANGUAGE_LABELS } from '../lib/languages';
import { type LanguageCode } from '../lib/live';

const OUTCOMES: readonly (readonly [string, string])[] = [
  ['achieved', 'Achieved'],
  ['partial', 'Partly achieved'],
  ['not_achieved', 'Not achieved'],
  ['needs_caller', 'Needs the caller'],
];

/** "es-MX → en-US" → "Spanish → English" (codes the page does not know stay as they are). */
const pairName = (pair: string): string =>
  pair
    .split(' → ')
    .map((code) => (code in LANGUAGE_LABELS ? LANGUAGE_LABELS[code as LanguageCode].name : code))
    .join(' → ');

const ms = (value: number | null): string => (value === null ? '—' : `${value.toLocaleString('en-US')} ms`);

/**
 * How Hablo is doing, for the presenter (ADR 0020): counts and latencies, nothing personal.
 * Refreshes every 10 seconds; numbers are plain text so screen readers read them as they are.
 */
export function InsightsPage(props: { readonly presenterKey: string }) {
  const [insights, setInsights] = useState<Insights | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const next = await api.insights(props.presenterKey);
        if (!stop) setInsights(next);
      } catch {
        if (!stop) setError(true);
      }
    };
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [props.presenterKey]);

  if (error) {
    return (
      <main id="main">
        <section className="notice">
          <p className="notice__title" role="alert">
            This insights link is not valid.
          </p>
          <p>Use the full link with its key, from the server's PRESENTER_KEY setting.</p>
          <p>
            <a href="/">Go to the home page</a>
          </p>
        </section>
      </main>
    );
  }
  if (insights === null) {
    return (
      <main id="main" className="insights" aria-busy="true">
        <h1>How Hablo is doing</h1>
        <p className="muted" role="status">
          Loading insights…
        </p>
        <dl className="tiles" aria-hidden="true">
          {[0, 1, 2, 3].map((tile) => (
            <div key={tile} className="tile">
              <dt className="skeleton" />
              <dd className="skeleton" />
            </div>
          ))}
        </dl>
      </main>
    );
  }
  const { missions, calls } = insights;
  const tiles: readonly (readonly [string, string])[] = [
    ['Calls made for people', missions.missions.toLocaleString('en-US')],
    ['Goal achieved', missions.successRate === null ? '—' : `${Math.round(missions.successRate * 100)}%`],
    ['First word, median', ms(calls.firstTokenP50Ms)],
    ['First word, 95th percentile', ms(calls.firstTokenP95Ms)],
    ['Times callers talked over Hablo', calls.interruptions.toLocaleString('en-US')],
    ['Questions asked mid-call', `${missions.consults.answered} of ${missions.consults.asked} answered`],
    [
      'Reached on a later try',
      missions.retries === undefined
        ? '—'
        : missions.retries.retried === 0
          ? 'None needed'
          : `${missions.retries.reachedLater} of ${missions.retries.retried} retried`,
    ],
    ['Waiting for another try', (missions.retries?.waiting ?? 0).toLocaleString('en-US')],
  ];

  return (
    <main id="main" className="insights">
      <h1>How Hablo is doing</h1>
      <p className="muted">
        Counts and latencies since the last restart, no personal data. Updates every 10 seconds.
      </p>
      <dl className="tiles">
        {tiles.map(([label, value]) => (
          <div className="tile" key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <div className="insight-tables">
        <table>
          <caption>Outcomes</caption>
          <thead>
            <tr>
              <th scope="col">Outcome</th>
              <th scope="col">Calls</th>
            </tr>
          </thead>
          <tbody>
            {OUTCOMES.map(([key, label]) => (
              <tr key={key}>
                <th scope="row">{label}</th>
                <td>{missions.outcomes[key] ?? 0}</td>
              </tr>
            ))}
            {missions.failures.map((failure) => (
              <tr key={failure.reason}>
                <th scope="row">Not completed: {failure.reason}</th>
                <td>{failure.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <table>
          <caption>Languages bridged</caption>
          <thead>
            <tr>
              <th scope="col">Caller → callee</th>
              <th scope="col">Calls</th>
            </tr>
          </thead>
          <tbody>
            {missions.languagePairs.length === 0 ? (
              <tr>
                <td colSpan={2}>No calls yet.</td>
              </tr>
            ) : (
              missions.languagePairs.map((pair) => (
                <tr key={pair.pair}>
                  <th scope="row">{pairName(pair.pair)}</th>
                  <td>{pair.count}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </main>
  );
}
