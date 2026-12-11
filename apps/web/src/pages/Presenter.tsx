import { useEffect, useState } from 'react';

import { api } from '../api';
import { type LanguageCode } from '../lib/live';
import { Conversation } from './Conversation';

/** Follows the latest conversation on the server (recording the demo video with real phones). */
export function Presenter(props: { readonly presenterKey: string; readonly language: LanguageCode }) {
  const [current, setCurrent] = useState<{ conversationId: string; liveKey: string } | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    let stop = false;
    const poll = async () => {
      try {
        const latest = await api.latest(props.presenterKey);
        if (!stop && latest.conversationId !== null && latest.liveKey !== undefined) {
          const next = { conversationId: latest.conversationId, liveKey: latest.liveKey };
          setCurrent((previous) => (previous?.conversationId === next.conversationId ? previous : next));
        }
      } catch {
        if (!stop) setError(true);
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 3000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [props.presenterKey]);

  if (error) {
    return (
      <main id="main" className="home">
        <p className="error" role="alert">
          This presenter link is not valid.
        </p>
      </main>
    );
  }
  if (current === null) {
    return (
      <main id="main" className="home">
        <h1>Waiting for a call…</h1>
        <p className="muted">Call Hablo; the conversation appears here live.</p>
      </main>
    );
  }
  return (
    <Conversation
      key={current.conversationId}
      conversationId={current.conversationId}
      liveKey={current.liveKey}
      language={props.language}
      clientId={null}
    />
  );
}
