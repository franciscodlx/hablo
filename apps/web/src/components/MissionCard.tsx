import { Icon, type IconName } from './Icon';
import { LANGUAGE_LABELS } from '../lib/languages';
import { type MissionView, nextTryText, type Sms, statusText } from '../lib/live';

const OUTCOME: Readonly<
  Record<NonNullable<MissionView['outcome']>['status'], { readonly text: string; readonly icon: IconName }>
> = {
  achieved: { text: 'Achieved', icon: 'check' },
  partial: { text: 'Partly done', icon: 'half' },
  not_achieved: { text: 'Not possible', icon: 'cross' },
  needs_caller: { text: 'They need you', icon: 'hand' },
};

/** Why a call is waiting or failed, in words (ADR 0021, 0022). */
const REASONS: Readonly<Record<string, string>> = {
  requested: 'at the time you chose',
  closed: 'they are closed right now',
  'no-answer': 'no answer',
  'hablo-busy': 'Hablo was busy',
};

/** The mission at a glance: who, what, where it stands, and the result. */
export function MissionCard(props: { readonly mission: MissionView | null; readonly sms: readonly Sms[] }) {
  const { mission } = props;
  const nextTry = mission === null ? null : nextTryText(mission);
  if (mission === null) {
    return (
      <section className="card mission" aria-labelledby="mission-title">
        <h2 id="mission-title">The call</h2>
        <p className="muted">
          Tell Hablo who to call and why. The plan appears here before anything happens.
        </p>
      </section>
    );
  }
  return (
    <section className="card mission" aria-labelledby="mission-title">
      <h2 id="mission-title">Calling {mission.targetName}</h2>
      <p className={`status status--${mission.status}`} role="status">
        {statusText(mission)}
      </p>
      <dl className="facts">
        <dt>Goal</dt>
        <dd>{mission.goal}</dd>
        <dt>Number</dt>
        <dd>{mission.targetPhone}</dd>
        <dt>Language there</dt>
        <dd>{LANGUAGE_LABELS[mission.targetLanguage].name}</dd>
        {nextTry !== null && (
          <>
            <dt>Next try</dt>
            <dd>{nextTry}</dd>
          </>
        )}
        {(mission.attempts ?? 0) > 1 && (
          <>
            <dt>Tries</dt>
            <dd>{mission.attempts}</dd>
          </>
        )}
      </dl>
      {mission.consults.length > 0 && (
        <>
          <h3>Asked you</h3>
          <ul className="plain">
            {mission.consults.map((consult) => (
              <li key={consult.question}>
                {consult.question} — <span className="muted">{consult.status}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {mission.outcome !== null && (
        <div className={`outcome outcome--${mission.outcome.status}`}>
          <h3>
            <Icon name={OUTCOME[mission.outcome.status].icon} />
            {OUTCOME[mission.outcome.status].text}
          </h3>
          <p lang={mission.requesterLanguage}>{mission.outcome.callerSummary}</p>
          {mission.outcome.details.length > 0 && (
            <ul className="chips" aria-label="Details">
              {mission.outcome.details.map((detail) => (
                <li key={detail}>{detail}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {mission.failure !== null && mission.outcome === null && (
        <p className="failure">
          {mission.status === 'scheduled' ? 'Not yet: ' : 'Why: '}
          {REASONS[mission.failure] ?? mission.failure.replaceAll('-', ' ')}
        </p>
      )}
      {props.sms.map((sms, index) => (
        <p
          key={`${String(index)}-${sms.body}`}
          className={sms.fromCaller ? 'sms sms--in' : 'sms'}
          lang={mission.requesterLanguage}
        >
          <Icon name={sms.fromCaller ? 'reply' : 'message'} />
          <span className="visually-hidden">
            {sms.fromCaller ? 'Text message you sent: ' : 'Text message sent: '}
          </span>
          {sms.body}
        </p>
      ))}
    </section>
  );
}
