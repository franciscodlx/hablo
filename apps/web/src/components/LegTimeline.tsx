import { type CallState, LEG_TITLES } from '../lib/live';

/** Every phone line of the conversation, and which ones are live right now. */
export function LegTimeline(props: { readonly calls: readonly CallState[] }) {
  if (props.calls.length === 0) return null;
  return (
    <ol className="timeline" aria-label="Phone lines">
      {props.calls.map((call) => (
        <li
          key={call.callSid}
          className={call.active ? 'timeline__item timeline__item--live' : 'timeline__item'}
        >
          <span className="timeline__dot" aria-hidden="true" />
          {LEG_TITLES[call.leg]}
          <span className="visually-hidden">{call.active ? ' (live)' : ' (ended)'}</span>
          {call.active && (
            <span className="live-badge" aria-hidden="true">
              LIVE
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}
