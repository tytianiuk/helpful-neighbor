import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { authApi, executorApi, meApi } from '../api/endpoints';
import type { Profile, SessionUser } from '../api/types';
import { queryKeys } from '../lib/query-keys';
import { clearLocalData } from '../offline/db';
import { mutationQueue } from '../offline/queue';
import { sessionStore, type Session } from './session-store';

interface AuthValue {
  session: Session | null;
  /** Прапорці ролей: свіжі з /me, а без мережі — збережені в сесії. */
  user: SessionUser | null;
  profile: UseQueryResult<Profile>;
  login(idToken: string): Promise<void>;
  logout(): Promise<void>;
  /** Прибирає з пристрою все, що стосується акаунта. */
  forget(): Promise<void>;
}

const AuthContext = createContext<AuthValue | null>(null);

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth поза AuthProvider');
  return value;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const session = useSyncExternalStore(sessionStore.subscribe, sessionStore.get);
  const profile = useQuery({ queryKey: queryKeys.me, queryFn: meApi.get, enabled: !!session });

  useEffect(() => {
    if (profile.data) sessionStore.updateUser(profile.data);
  }, [profile.data]);

  // Сесія зникла (logout, 401, інша вкладка): розшифровані дані не лишаються в пам'яті
  useEffect(() => {
    if (!session) client.removeQueries();
    void mutationQueue.refresh();
  }, [session?.user.user_guid, client]); // eslint-disable-line react-hooks/exhaustive-deps

  const login = useCallback(async (idToken: string) => {
    sessionStore.start(await authApi.google(idToken));
  }, []);

  const forget = useCallback(async () => {
    sessionStore.clear();
    await clearLocalData();
    await mutationQueue.refresh();
    client.removeQueries();
  }, [client]);

  const logout = useCallback(async () => {
    // Без мережі вихід усе одно відбувається локально
    if (sessionStore.get()?.user.can_execute) await executorApi.offline().catch(() => undefined);
    await authApi.logout().catch(() => undefined);
    await forget();
  }, [forget]);

  const value = useMemo<AuthValue>(() => {
    const fresh = profile.data?.user_guid === session?.user.user_guid ? profile.data : undefined;
    const user = session
      ? {
          user_guid: session.user.user_guid,
          can_execute: fresh?.can_execute ?? session.user.can_execute,
          is_moderator: fresh?.is_moderator ?? session.user.is_moderator,
        }
      : null;
    return { session, user, profile, login, logout, forget };
  }, [session, profile, login, logout, forget]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
