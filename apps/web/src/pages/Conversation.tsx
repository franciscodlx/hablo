import { type ReactNode, useEffect, useRef, useState } from 'react';

import { api } from '../api';
import { Composer } from '../components/Composer';
import { LegTimeline } from '../components/LegTimeline';
import { MissionCard } from '../components/MissionCard';
import { Transcript } from '../components/Transcript';
import { EXAMPLES } from '../lib/languages';
import { activeCallerLine, CALLER_LEGS, type LanguageCode, legLanguage, linesOf } from '../lib/live';
import { canSpeak, speak, stopSpeaking } from '../lib/speech';
import { useLive } from '../lib/use-live';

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

  return (
    <main id="main" className="conversation">
      {props.banner}
      <div className="conversation__head">
        <h1>Your call</h1>
        <p className="connection" role="status">
          {connected ? 'Live' : 'Connecting…'}
        </p>
      </div>
      <LegTimeline calls={state.calls} />

      {ringing && (
        <p className="ringing" role="alert">
          {yourLine.leg === 'consult'
            ? '📞 Hablo is calling you: the other side needs an answer.'
            : '📞 Hablo is calling you back with the result.'}
        </p>
      )}

      <div className="lines">
        <section className="card line-panel" aria-labelledby="your-line">
          <h2 id="your-line">
            <span className="line-tag">Line 1</span> You ⇄ Hablo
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

        <section className="card line-panel" aria-labelledby="hablo-line">
          <h2 id="hablo-line">
            <span className="line-tag line-tag--hablo">Line 2</span> Hablo ⇄{' '}
            {state.mission?.targetName ?? 'them'}
          </h2>
          <Transcript
            lines={habloLines}
            mission={state.mission}
            fallbackLanguage={props.language}
            label={`Hablo's call to ${state.mission?.targetName ?? 'the other side'}`}
            empty="Hablo calls as soon as you confirm and hang up."
            otherParty={state.mission?.targetName ?? 'They'}
          />
        </section>

        <MissionCard mission={state.mission} sms={state.sms} />
      </div>
    </main>
  );
}
