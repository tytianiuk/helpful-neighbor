import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { meApi } from '../api/endpoints';
import { useAuth } from '../auth/AuthProvider';
import { WS_URL } from '../config';
import { mutationQueue } from '../offline/queue';
import { startQueueTriggers } from '../offline/triggers';
import { applySentMutation, applyServerEvent } from './apply-event';
import { RealtimeClient, type RealtimeStatus } from './ws-client';

interface RealtimeValue {
  status: RealtimeStatus;
  ping(lat: number, lng: number): boolean;
  onReconnect(listener: () => void): () => void;
}

const RealtimeContext = createContext<RealtimeValue>({
  status: 'closed',
  ping: () => false,
  onReconnect: () => () => undefined,
});

export const useRealtime = () => useContext(RealtimeContext);

export function RealtimeProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { session } = useAuth();
  const token = session?.token;
  const userGuid = session?.user.user_guid;
  const [status, setStatus] = useState<RealtimeStatus>('closed');
  const socket = useRef<RealtimeClient | null>(null);
  const reconnectListeners = useRef(new Set<() => void>());

  useEffect(() => {
    if (!token || !userGuid) return;
    const client = new RealtimeClient(WS_URL, token, {
      onStatus: setStatus,
      onEvent: (event) => applyServerEvent(queryClient, userGuid, event),
      onReconnect: () => {
        void queryClient.invalidateQueries();
        void mutationQueue.flush();
        reconnectListeners.current.forEach((listener) => listener());
      },
      // 401 від /me завершує сесію (api/http.ts)
      onAuthSuspect: () => void meApi.get().catch(() => undefined),
    });
    socket.current = client;
    client.start();

    const wake = () => client.wake();
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);

    const stopTriggers = startQueueTriggers();
    const unsubscribe = mutationQueue.onSent((event) => applySentMutation(queryClient, event));

    return () => {
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
      stopTriggers();
      unsubscribe();
      client.stop();
      socket.current = null;
      setStatus('closed');
    };
  }, [token, userGuid, queryClient]);

  const ping = useCallback((lat: number, lng: number) => socket.current?.send('PING_LOCATION', { lat, lng }) ?? false, []);
  const onReconnect = useCallback((listener: () => void) => {
    reconnectListeners.current.add(listener);
    return () => void reconnectListeners.current.delete(listener);
  }, []);

  const value = useMemo(() => ({ status, ping, onReconnect }), [status, ping, onReconnect]);
  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}
