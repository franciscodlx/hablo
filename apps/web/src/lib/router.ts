import { useEffect, useState } from 'react';

/** A tiny history router: the app has three screens. */
export function navigate(to: string): void {
  window.history.pushState(null, '', to);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function useLocation(): URL {
  const [url, setUrl] = useState(() => new URL(window.location.href));
  useEffect(() => {
    const update = () => {
      setUrl(new URL(window.location.href));
    };
    window.addEventListener('popstate', update);
    return () => {
      window.removeEventListener('popstate', update);
    };
  }, []);
  return url;
}

/** The text-call client of a conversation lives in this tab only (it can speak on the lines). */
export const textClients = {
  save: (conversationId: string, clientId: string) => {
    sessionStorage.setItem(`hablo:client:${conversationId}`, clientId);
  },
  load: (conversationId: string) => sessionStorage.getItem(`hablo:client:${conversationId}`),
};
