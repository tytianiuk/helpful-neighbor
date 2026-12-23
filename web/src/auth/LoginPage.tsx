import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { ErrorBanner } from '../components/ui';
import { DEV_TOOLS } from '../config';
import { useAuth } from './AuthProvider';
import { GoogleSignIn } from './GoogleSignIn';

function DevTokenForm({ onSubmit, busy }: { onSubmit(token: string): void; busy: boolean }) {
  const [token, setToken] = useState('');
  return (
    <form
      className="dev stack"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(token.trim());
      }}
    >
      <label>
        DEV: Google ID Token
        <textarea rows={4} spellCheck={false} value={token} onChange={(e) => setToken(e.target.value)} />
      </label>
      <button type="submit" className="button button-secondary" disabled={!token.trim() || busy}>
        Увійти з токеном
      </button>
    </form>
  );
}

export function LoginPage() {
  const { login } = useAuth();
  const signIn = useMutation({ mutationFn: login });

  return (
    <main className="content login stack">
      <img src="/icon.svg" alt="" width={96} height={96} />
      <h1>Сусід-помічник</h1>
      <p>Мікродоручення від сусідів у радіусі 2 км.</p>
      <GoogleSignIn onCredential={(token) => signIn.mutate(token)} />
      <ErrorBanner error={signIn.error} />
      {DEV_TOOLS && <DevTokenForm busy={signIn.isPending} onSubmit={(token) => signIn.mutate(token)} />}
    </main>
  );
}
