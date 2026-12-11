import { useEffect, useReducer } from 'react';

import { api } from '../api';
import { emptyLive, type LiveEvent, type LiveState, reduceLive } from './live';

type Action = { readonly kind: 'reset' } | { readonly kind: 'event'; readonly event: LiveEvent };

function reducer(state: LiveState, action: Action): LiveState {
  return action.kind === 'reset' ? emptyLive : reduceLive(state, action.event);
}

const EVENT_TYPES = ['line', 'call', 'mission', 'sms'] as const;

/**
 * Follows a conversation over Server-Sent Events. The server replays the history on every (re)connection,
 * so the state is reset when the stream opens.
 */
export function useLive(
  conversationId: string | null,
  key: string | null,
): { state: LiveState; connected: boolean } {
  const [state, dispatch] = useReducer(reducer, emptyLive);
  const [connected, setConnected] = useReducer((_: boolean, next: boolean) => next, false);

  useEffect(() => {
    if (conversationId === null || key === null) return;
    const source = new EventSource(api.liveUrl(conversationId, key));
    source.onopen = () => {
      dispatch({ kind: 'reset' });
      setConnected(true);
    };
    source.onerror = () => {
      setConnected(false);
    };
    const onEvent = (message: MessageEvent<string>) => {
      dispatch({ kind: 'event', event: JSON.parse(message.data) as LiveEvent });
    };
    for (const type of EVENT_TYPES) source.addEventListener(type, onEvent);
    return () => {
      source.close();
    };
  }, [conversationId, key]);

  return { state, connected };
}
