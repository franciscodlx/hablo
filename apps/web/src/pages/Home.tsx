import { type SyntheticEvent, useId, useState } from 'react';

import { ApiError, api, type ServerConfig } from '../api';
import { Icon } from '../components/Icon';
import { LANGUAGE_LABELS } from '../lib/languages';
import { type LanguageCode } from '../lib/live';

const CALL_ME_ERRORS: Readonly<Record<string, string>> = {
  'bad-code': 'That access code is not right.',
  'bad-number': 'Type the full number with the country code, like +1 415 555 0134.',
  'not-allowed': 'Hablo cannot call that country yet.',
  'too-many': 'Too many calls for now. Try again later.',
};

export function Home(props: {
  readonly config: ServerConfig | null;
  readonly language: LanguageCode;
  readonly onLanguage: (language: LanguageCode) => void;
  readonly onTextCall: () => Promise<void>;
  readonly onVoiceCall: () => Promise<void>;
  readonly onCalledMe: (conversationId: string, liveKey: string) => void;
}) {
  const languageId = useId();
  const [starting, setStarting] = useState<'text' | 'voice' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const config = props.config;

  const begin = async (kind: 'text' | 'voice') => {
    setStarting(kind);
    setError(null);
    try {
      await (kind === 'text' ? props.onTextCall() : props.onVoiceCall());
    } catch {
      setError(
        kind === 'voice'
          ? 'Could not start the call. Check that the microphone is allowed.'
          : 'Hablo is busy right now. Try again in a minute.',
      );
      setStarting(null);
    }
  };

  const callMe = async (event: SyntheticEvent) => {
    event.preventDefault();
    setError(null);
    try {
      const { conversationId, liveKey } = await api.callMe(phone, props.language, code);
      props.onCalledMe(conversationId, liveKey);
    } catch (failure) {
      setError(
        failure instanceof ApiError
          ? (CALL_ME_ERRORS[failure.code] ?? 'The call could not be placed.')
          : 'The call could not be placed.',
      );
    }
  };

  return (
    <main id="main" className="home">
      <section className="hero" aria-labelledby="hero-title">
        <p className="eyebrow">A voice agent that makes phone calls for you</p>
        <h1 id="hero-title">
          Tell me what you need.
          <br />
          <em>I&apos;ll make the call.</em>
        </h1>
        <p className="lede">
          Ask in your language. Hablo calls the clinic, landlord or school in theirs, gets through the phone
          menu, checks with you if they need something only you know, and calls you back with the result.
        </p>
      </section>

      <section className="card start" aria-labelledby="start-title">
        <h2 id="start-title">Try it</h2>
        <div className="field">
          <label htmlFor={languageId}>I speak</label>
          <select
            id={languageId}
            value={props.language}
            onChange={(event) => {
              props.onLanguage(event.target.value as LanguageCode);
            }}
          >
            {(config?.languages ?? (['en-US', 'es-MX', 'pt-BR', 'fr-FR'] as const)).map((language) => (
              <option key={language} value={language}>
                {LANGUAGE_LABELS[language].native}
              </option>
            ))}
          </select>
        </div>

        {error !== null && (
          <p className="error" role="alert">
            {error}
          </p>
        )}

        <div className="options">
          {config?.voice === true && (
            <button
              type="button"
              className="option"
              disabled={starting !== null}
              onClick={() => void begin('voice')}
            >
              <span className="option__icon" aria-hidden="true">
                <Icon name="mic" />
              </span>
              <span className="option__title">Call from this browser</span>
              <span className="option__text">A real call with your microphone. Free for you.</span>
            </button>
          )}
          {config?.textCalls === true && (
            <button
              type="button"
              className="option"
              disabled={starting !== null}
              onClick={() => void begin('text')}
            >
              <span className="option__icon" aria-hidden="true">
                <Icon name="keyboard" />
              </span>
              <span className="option__title">Call by typing</span>
              <span className="option__text">
                The same call, in text: you type what you would say. No microphone needed.
              </span>
            </button>
          )}
        </div>

        {config?.callMe === true && (
          <form className="call-me" onSubmit={(event) => void callMe(event)}>
            <h3>Or have Hablo call your phone</h3>
            <div className="field">
              <label htmlFor="call-me-phone">Your phone number, with country code</label>
              <input
                id="call-me-phone"
                type="tel"
                autoComplete="tel"
                inputMode="tel"
                placeholder="+1 415 555 0134"
                value={phone}
                required
                onChange={(event) => {
                  setPhone(event.target.value);
                }}
              />
            </div>
            <div className="field">
              <label htmlFor="call-me-code">Access code</label>
              <input
                id="call-me-code"
                type="text"
                autoComplete="off"
                value={code}
                required
                onChange={(event) => {
                  setCode(event.target.value);
                }}
              />
            </div>
            <button type="submit" className="button button--primary">
              Call me
            </button>
          </form>
        )}

        {config?.phoneNumber !== null && config?.phoneNumber !== undefined && (
          <p className="dial">
            Or dial <a href={`tel:${config.phoneNumber}`}>{config.phoneNumber}</a> from any phone.
          </p>
        )}
      </section>

      <section className="how" aria-labelledby="how-title">
        <h2 id="how-title">How it works</h2>
        <ol className="steps">
          <li>
            <strong>You tell Hablo</strong> who to call and what you need, in your language. It reads the plan
            back and waits for your yes.
          </li>
          <li>
            <strong>Hablo calls them</strong> in their language and says it is an AI calling on your behalf.
            It presses the menu keys and waits on hold.
          </li>
          <li>
            <strong>If they need you</strong>, Hablo puts them on hold and calls you on a second line.
          </li>
          <li>
            <strong>You get the result</strong>: a call back and a text, in your language.
          </li>
        </ol>
      </section>
    </main>
  );
}
