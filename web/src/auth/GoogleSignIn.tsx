import { useEffect, useRef, useState } from 'react';
import { GOOGLE_CLIENT_ID } from '../config';

const SCRIPT_URL = 'https://accounts.google.com/gsi/client';

interface GoogleIdentity {
  accounts: {
    id: {
      initialize(options: { client_id: string; callback(response: { credential: string }): void }): void;
      renderButton(parent: HTMLElement, options: Record<string, string | number>): void;
    };
  };
}

declare global {
  interface Window {
    google?: GoogleIdentity;
  }
}

function loadScript(): Promise<void> {
  if (window.google) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SCRIPT_URL;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove(); // щоб наступна спроба завантажила знову
      reject(new Error('Не вдалося завантажити Google. Перевірте з’єднання.'));
    };
    document.head.append(script);
  });
}

/** Кнопка Google Identity Services; повертає ID Token (ADR_008). */
export function GoogleSignIn({ onCredential }: { onCredential(idToken: string): void }) {
  const container = useRef<HTMLDivElement>(null);
  const callback = useRef(onCredential);
  const [error, setError] = useState<string | null>(null);
  callback.current = onCredential;

  useEffect(() => {
    if (!GOOGLE_CLIENT_ID) return setError('Не задано VITE_GOOGLE_CLIENT_ID');
    let cancelled = false;
    loadScript().then(
      () => {
        if (cancelled || !container.current || !window.google) return;
        window.google.accounts.id.initialize({
          client_id: GOOGLE_CLIENT_ID,
          callback: ({ credential }) => callback.current(credential),
        });
        window.google.accounts.id.renderButton(container.current, { theme: 'outline', size: 'large', width: 280, locale: 'uk' });
      },
      (err: Error) => !cancelled && setError(err.message),
    );
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <div ref={container} className="google-button" />
      {error && (
        <p className="banner banner-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
