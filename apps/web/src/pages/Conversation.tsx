import { type ReactNode, useEffect, useRef, useState } from 'react';

import { api } from '../api';
import { Composer } from '../components/Composer';
import { Icon } from '../components/Icon';
import { LegTimeline } from '../components/LegTimeline';
import { MissionCard } from '../components/MissionCard';
import { Transcript } from '../components/Transcript';
import { EXAMPLES, LANGUAGE_LABELS } from '../lib/languages';
import {
  activeCallerLine,
  CALLER_LEGS,
  type LanguageCode,
  legLanguage,
  linesOf,
  statusText,
} from '../lib/live';
import { canSpeak, speak, stopSpeaking } from '../lib/speech';
import { useLive } from '../lib/use-live';

/** Where the latest words were said, after the speaker's name in the captions. */
const CAPTION_LEG: Readonly<Record<string, string>> = {
  intake: 'on your line',
  mission: 'on the call',
  consult: 'asking you',
  callback: 'calling you back',
};

const PROMPTS: Readonly<Record<string, string>> = {
  intake: 'What do you say to Hablo?',
  consult: 'Hablo needs an answer from you — type it:',
  callback: 'Hablo is calling you back — reply:',
};

/**
 * One conversation, live: your line with Hablo on the left, Hablo's call to the target on the right,
 * and the mission card. With a text-call client, you can talk on your line.
 */
export function Conversation(props: {
  readonly conversationId: string;
  readonly liveKey: string;
  readonly language: LanguageCode;
  /** Present on text calls started in this tab. */
  readonly clientId: string | null;
  /** Shown above everything (voice controls, presenter notes). */
  readonly banner?: ReactNode;
  /** Call Hablo again as the same caller, to change or cancel a call that is waiting (ADR 0022). */
  readonly onCallAgain?: () => Promise<void>;
  /** The presenter view (the demo video): the latest words, large, as live captions. */
  readonly captions?: boolean;
}) {
  const [callingAgain, setCallingAgain] = useState(false);
  const [againError, setAgainError] = useState<string | null>(null);
  const { state, connected } = useLive(props.conversationId, props.liveKey);
  const [readAloud, setReadAloud] = useState(false);
  const spokenCount = useRef(0);
  const yourLine = activeCallerLine(state);
  const yourLines = linesOf(state, CALLER_LEGS);
  const habloLines = linesOf(state, ['mission']);
  const ringing = yourLine !== null && yourLine.leg !== 'intake';
  const lost = useLost(connected, state.lines.length > 0);
  const mission = state.mission;
  const latest = state.lines.at(-1);

  // Read Hablo's new lines on your line aloud, if asked.
  useEffect(() => {
    const fresh = yourLines.slice(spokenCount.current);
    spokenCount.current = yourLines.length;
    if (!readAloud) return;
    for (const line of fresh) {
      if (line.speaker === 'hablo') speak(line.text, legLanguage(line.leg, state.mission, props.language));
    }
  }, [yourLines, readAloud, state.mission, props.language]);

  const clientId = props.clientId;
  const lineSid = yourLine?.callSid;

  if (lost) {
    return (
      <main id="main">
        <section className="notice" aria-labelledby="lost-title">
          <h1 id="lost-title">This call can&apos;t be shown</h1>
          <p>
            The link may be incomplete, or the call is too old to replay. Calls in progress appear here live.
          </p>
          <p>
            <a href="/">Start a new call</a>
          </p>
        </section>
      </main>
    );
  }

  return (
    <main id="main" className="conversation">
      {props.banner}
      <section className="now" aria-labelledby="call-title">
        <div className="now__head">
          <h1 id="call-title">
            {mission === null ? 'Your call' : `Your call to ${capitalize(mission.targetName)}`}
          </h1>
          <p className={connected ? 'connection connection--live' : 'connection'} role="status">
            {connected ? 'Live' : 'Connecting…'}
          </p>
        </div>
        <p className="now__status">
          {mission === null ? 'Tell Hablo who to call and why.' : statusText(mission)}
        </p>
        <LegTimeline calls={state.calls} />
      </section>

      {props.captions === true && (
        <section className="caption" aria-label="Now speaking">
          {latest === undefined ? (
            <p className="caption__text">Waiting for the first words…</p>
          ) : (
            <>
              <p className="caption__who">
                <span>
                  {speakerName(latest, mission?.targetName)}, {CAPTION_LEG[latest.leg]}
                </span>
                <span>{LANGUAGE_LABELS[legLanguage(latest.leg, mission, props.language)].name}</span>
              </p>
              <p
                key={`${latest.at}-${String(state.lines.length)}`}
                className="caption__text caption__text--fresh"
                lang={legLanguage(latest.leg, mission, props.language)}
              >
                {latest.text}
              </p>
            </>
          )}
        </section>
      )}

      {ringing && (
        <p className="ringing" role="alert">
          <Icon name="phoneIncoming" />
          {yourLine.leg === 'consult'
            ? 'Hablo is calling you: the other side needs an answer.'
            : 'Hablo is calling you back with the result.'}
        </p>
      )}

      <div className="lines">
        <section className="card line-panel" aria-labelledby="your-line">
          <h2 id="your-line">
            <span className="line-tag">
              Line 1 · {LANGUAGE_LABELS[mission?.requesterLanguage ?? props.language].name}
            </span>
            You and Hablo
          </h2>
          <Transcript
            lines={yourLines}
            mission={state.mission}
            fallbackLanguage={props.language}
            label="Your line with Hablo"
            empty="Hablo will greet you in a moment."
            otherParty="You"
          />
          {clientId !== null && lineSid !== undefined && (
            <Composer
              prompt={PROMPTS[yourLine?.leg ?? 'intake'] ?? PROMPTS['intake'] ?? ''}
              placeholder={yourLine?.leg === 'intake' && yourLines.length < 3 ? EXAMPLES[props.language] : ''}
              onSay={async (text) => {
                await api.say(clientId, lineSid, text);
              }}
              onPress={async (digits) => {
                await api.press(clientId, lineSid, digits);
              }}
              onHangUp={async () => {
                stopSpeaking();
                await api.hangUp(clientId, lineSid);
              }}
            />
          )}
          {clientId !== null && lineSid === undefined && (
            <p className="muted">You are not on the line right now. Hablo will call you when it needs you.</p>
          )}
          {clientId !== null &&
            lineSid === undefined &&
            state.mission?.status === 'scheduled' &&
            props.onCallAgain !== undefined && (
              <div className="call-again">
                <button
                  type="button"
                  className="button"
                  disabled={callingAgain}
                  onClick={() => {
                    const callAgain = props.onCallAgain;
                    if (callAgain === undefined) return;
                    setCallingAgain(true);
                    setAgainError(null);
                    callAgain().catch(() => {
                      setAgainError('Hablo could not take the call. Try again in a minute.');
                      setCallingAgain(false);
                    });
                  }}
                >
                  Call Hablo about this call
                </button>
                <p className="muted">Change the time, or cancel it.</p>
                {againError !== null && <p role="alert">{againError}</p>}
              </div>
            )}
          {clientId !== null && canSpeak() && (
            <label className="toggle">
              <input
                type="checkbox"
                checked={readAloud}
                onChange={(event) => {
                  setReadAloud(event.target.checked);
                  if (!event.target.checked) stopSpeaking();
                }}
              />
              Read Hablo&apos;s replies aloud
            </label>
          )}
        </section>

        <section className="card line-panel line-panel--hablo" aria-labelledby="hablo-line">
          <h2 id="hablo-line">
            <span className="line-tag line-tag--hablo">
              Line 2{mission === null ? '' : ` · ${LANGUAGE_LABELS[mission.targetLanguage].name}`}
            </span>
            Hablo and {mission?.targetName ?? 'them'}
          </h2>
          <Transcript
            lines={habloLines}
            mission={state.mission}
            fallbackLanguage={props.language}
            label={`Hablo's call to ${state.mission?.targetName ?? 'the other side'}`}
            empty="Hablo calls as soon as you confirm and hang up."
            otherParty={capitalize(state.mission?.targetName ?? 'They')}
          />
        </section>

        <MissionCard mission={state.mission} sms={state.sms} />
      </div>
    </main>
  );
}

/** "la clínica Sunrise" → "La clínica Sunrise": names start a heading. */
function capitalize(text: string): string {
  return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

/**
 * The stream never opened, or nothing came for a while with no history: the link is wrong or the call is
 * gone. Calls in progress replay their history at once, so a few seconds is plenty.
 */
function useLost(connected: boolean, hasLines: boolean): boolean {
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setTimedOut(true);
    }, 8000);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  return timedOut && !connected && !hasLines;
}

/** Who said the latest words, for the captions. */
function speakerName(
  line: { readonly speaker: string; readonly leg: string },
  target: string | undefined,
): string {
  if (line.speaker === 'hablo') return 'Hablo';
  if (line.speaker === 'note') return 'Note';
  if (line.speaker === 'keys') return 'Hablo pressed';
  return line.leg === 'mission' ? capitalize(target ?? 'They') : 'Caller';
}
