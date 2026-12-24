import type { Call } from '@twilio/voice-sdk';
import { useEffect, useRef, useState } from 'react';

import { api, type ServerConfig } from './api';
import { Icon } from './components/Icon';
import { type LanguageCode } from './lib/live';
import { navigate, textClients, useLocation } from './lib/router';
import { startVoiceCall, type VoiceSession, waitForConversation } from './lib/voice';
import { Conversation } from './pages/Conversation';
import { Home } from './pages/Home';
import { InsightsPage } from './pages/Insights';
import { Presenter } from './pages/Presenter';

const LANGUAGES: readonly LanguageCode[] = ['en-US', 'es-MX', 'pt-BR', 'fr-FR'];

function initialLanguage(): LanguageCode {
  const saved = localStorage.getItem('hablo:language');
  if (saved !== null && (LANGUAGES as readonly string[]).includes(saved)) return saved as LanguageCode;
  const browser = navigator.language.toLowerCase();
  return LANGUAGES.find((code) => code.slice(0, 2) === browser.slice(0, 2)) ?? 'en-US';
}

export function App() {
  const url = useLocation();
  const [config, setConfig] = useState<ServerConfig | null>(null);
  const [language, setLanguage] = useState<LanguageCode>(initialLanguage);
  const [voice, setVoice] = useState<VoiceSession | null>(null);
  const [incoming, setIncoming] = useState<Call | null>(null);
  const [muted, setMuted] = useState(false);
  /** The call currently on this tab's line (the intake, then a consult or callback that was answered). */
  const callRef = useRef<Call | null>(null);

  useEffect(() => {
    void api.config().then(setConfig, () => {
      setConfig(null);
    });
  }, []);

  const chooseLanguage = (next: LanguageCode) => {
    setLanguage(next);
    localStorage.setItem('hablo:language', next);
  };

  const open = (conversationId: string, liveKey: string) => {
    navigate(`/c/${conversationId}?key=${encodeURIComponent(liveKey)}`);
  };

  const route = url.pathname.match(/^\/c\/(CA[a-zA-Z0-9]+)$/u);
  const key = url.searchParams.get('key');

  const voiceBanner =
    voice === null ? null : (
      <div className="voice-bar" role="region" aria-label="Voice call controls">
        {incoming !== null ? (
          <>
            <p role="alert">
              <Icon name="phoneIncoming" />
              Hablo is calling you.
            </p>
            <button
              type="button"
              className="button button--primary"
              onClick={() => {
                incoming.accept();
                callRef.current = incoming;
                setIncoming(null);
              }}
            >
              Answer
            </button>
            <button
              type="button"
              className="button button--danger"
              onClick={() => {
                incoming.reject();
                setIncoming(null);
              }}
            >
              Decline
            </button>
          </>
        ) : (
          <>
            <p>
              <Icon name="mic" />
              Voice call
            </p>
            <button
              type="button"
              className="button"
              aria-pressed={muted}
              onClick={() => {
                callRef.current?.mute(!muted);
                setMuted(!muted);
              }}
            >
              {muted ? 'Unmute' : 'Mute'}
            </button>
            <button
              type="button"
              className="button button--danger"
              onClick={() => {
                callRef.current?.disconnect();
              }}
            >
              Hang up
            </button>
          </>
        )}
      </div>
    );

  let page;
  if (route?.[1] !== undefined && key !== null) {
    page = (
      <Conversation
        key={route[1]}
        conversationId={route[1]}
        liveKey={key}
        language={language}
        clientId={textClients.load(route[1])}
        banner={voiceBanner}
        onCallAgain={async () => {
          const call = await api.startTextCall(language, { conversationId: route[1] ?? '', key });
          textClients.save(call.conversationId, call.clientId);
          open(call.conversationId, call.liveKey);
        }}
      />
    );
  } else if (url.pathname === '/insights' && key !== null) {
    page = <InsightsPage presenterKey={key} />;
  } else if (url.pathname === '/present' && key !== null) {
    page = <Presenter presenterKey={key} language={language} />;
  } else {
    page = (
      <Home
        config={config}
        language={language}
        onLanguage={chooseLanguage}
        onTextCall={async () => {
          const call = await api.startTextCall(language);
          textClients.save(call.conversationId, call.clientId);
          open(call.conversationId, call.liveKey);
        }}
        onVoiceCall={async () => {
          const { session, call } = await startVoiceCall(language, setIncoming);
          callRef.current = call;
          setVoice(session);
          const { conversationId, liveKey } = await waitForConversation(session);
          open(conversationId, liveKey);
        }}
        onCalledMe={open}
      />
    );
  }

  return (
    <div className={url.pathname === '/present' ? 'stage' : undefined}>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="site-header">
        <a
          href="/"
          className="brand"
          onClick={(event) => {
            event.preventDefault();
            navigate('/');
          }}
        >
          <span className="brand__mark" aria-hidden="true">
            <Icon name="phone" />
          </span>
          Hablo
        </a>
        <span className="site-header__tag">Twilio ConversationRelay · Meta Muse</span>
      </header>
      {page}
      <footer className="site-footer">
        <p>
          Hablo always tells the people it calls that it is an AI calling on your behalf. It never calls
          without your yes.
        </p>
      </footer>
    </div>
  );
}
