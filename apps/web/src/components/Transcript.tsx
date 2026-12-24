import { useEffect, useRef } from 'react';

import { Icon } from './Icon';
import { type LanguageCode, LEG_TITLES, type LineEvent, type MissionView, legLanguage } from '../lib/live';

const SPEAKER: Readonly<Record<LineEvent['speaker'], string>> = {
  caller: 'They said',
  hablo: 'Hablo',
  note: 'Note',
  keys: 'Hablo pressed',
};

/**
 * A live transcript. `role="log"` + `aria-live="polite"`: screen readers announce new lines without
 * interrupting. Every line carries its language, so they are pronounced correctly.
 */
export function Transcript(props: {
  readonly lines: readonly LineEvent[];
  readonly mission: MissionView | null;
  readonly fallbackLanguage: LanguageCode;
  readonly label: string;
  readonly empty: string;
  /** Name of the other party, e.g. "You" or the clinic's name. */
  readonly otherParty: string;
}) {
  const end = useRef<HTMLLIElement>(null);
  const count = props.lines.length;
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [count]);

  return (
    <div className="transcript" role="log" aria-live="polite" aria-label={props.label} tabIndex={0}>
      <ol className="transcript__list">
        {props.lines.length === 0 && <li className="transcript__empty">{props.empty}</li>}
        {props.lines.map((line, index) => {
          const heading = props.lines[index - 1]?.leg !== line.leg ? LEG_TITLES[line.leg] : null;
          const who = line.speaker === 'caller' ? props.otherParty : SPEAKER[line.speaker];
          return (
            <li key={`${line.at}-${String(index)}`} className={`line line--${line.speaker}`}>
              {heading !== null && <p className="line__leg">{heading}</p>}
              <p className="line__who">{who}</p>
              <p className="line__text" lang={legLanguage(line.leg, props.mission, props.fallbackLanguage)}>
                {line.speaker === 'keys' && <Icon name="keys" />}
                {line.text}
              </p>
            </li>
          );
        })}
        <li ref={end} aria-hidden="true" className="transcript__end" />
      </ol>
    </div>
  );
}
