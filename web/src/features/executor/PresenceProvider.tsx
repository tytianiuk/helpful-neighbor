import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { executorApi } from '../../api/endpoints';
import { ApiError, errorMessage } from '../../api/errors';
import { useAuth } from '../../auth/AuthProvider';
import { PING_INTERVAL_MS } from '../../config';
import { currentPosition, type Point } from '../../geo/presets';
import { useRealtime } from '../../realtime/RealtimeProvider';

const PRESENCE_TTL_MS = 30_000;
const GEO_ERROR = 'Доступ до геолокації заборонено або недоступний у браузері';

interface PresenceValue {
  online: boolean;
  busy: boolean;
  error: string | null;
  position: Point | null;
  /** Чи працює watchPosition. */
  tracking: boolean;
  /** Лише відстеження позиції, статус не змінюється. */
  useGps(): void;
  /** Свіжі координати пристрою, відстеження та вихід на лінію. */
  locate(): Promise<void>;
  /** З уже отриманими координатами; без них — те саме, що locate. */
  goOnline(): Promise<void>;
  goOffline(): Promise<void>;
}

const PresenceContext = createContext<PresenceValue | null>(null);

export function usePresence(): PresenceValue {
  const value = useContext(PresenceContext);
  if (!value) throw new Error('usePresence поза PresenceProvider');
  return value;
}

/** Живе на рівні застосунку, щоб пінги не зупинялись при переході між екранами. */
export function PresenceProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const { ping, onReconnect } = useRealtime();
  const [online, setOnline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [position, setPosition] = useState<Point | null>(null);
  const [tracking, setTracking] = useState(false);
  const positionRef = useRef(position);
  const lastSent = useRef(0);
  // Офлайн і logout скасовують вихід на лінію, що ще триває
  const attempt = useRef(0);
  positionRef.current = position;

  /** PUT ONLINE: повертає на лінію після того, як TTL міг спливти (ADR_002, ADR_011). */
  const announce = useCallback(async () => {
    const point = positionRef.current;
    if (!point) return;
    try {
      await executorApi.online(point.lat, point.lng);
      lastSent.current = Date.now();
      setError(null);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'EXECUTOR_NOT_VERIFIED') setOnline(false);
      setError(errorMessage(err));
      throw err;
    }
  }, []);

  const beat = useCallback(() => {
    const point = positionRef.current;
    if (!point) return;
    // Пристрій спав довше TTL: PING_LOCATION уже не поверне на лінію
    if (Date.now() - lastSent.current > PRESENCE_TTL_MS) {
      void announce().catch(() => undefined);
      return;
    }
    if (ping(point.lat, point.lng)) {
      lastSent.current = Date.now();
    } else {
      // Без WebSocket — HTTP-фолбек
      executorApi.location(point.lat, point.lng).then(
        () => (lastSent.current = Date.now()),
        () => undefined,
      );
    }
  }, [ping, announce]);

  useEffect(() => {
    if (!online) return;
    const timer = setInterval(beat, PING_INTERVAL_MS);
    const resync = () => void announce().catch(() => undefined);
    const onVisible = () => {
      if (document.visibilityState === 'visible') beat();
    };
    const unsubscribe = onReconnect(resync);
    window.addEventListener('online', resync);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      unsubscribe();
      window.removeEventListener('online', resync);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [online, beat, announce, onReconnect]);

  useEffect(() => {
    if (!tracking || !navigator.geolocation) return;
    const watch = navigator.geolocation.watchPosition(
      ({ coords }) => {
        setPosition({ lat: coords.latitude, lng: coords.longitude });
        setError(null);
      },
      () => setError(GEO_ERROR),
      { enableHighAccuracy: true, maximumAge: 5_000 },
    );
    return () => navigator.geolocation.clearWatch(watch);
  }, [tracking]);

  // Зміна телефону скидає can_execute
  useEffect(() => {
    if (!user?.can_execute) setOnline(false);
  }, [user?.can_execute]);

  useEffect(() => {
    if (!user) {
      attempt.current += 1;
      setPosition(null);
      setTracking(false);
      setError(null);
    }
  }, [user]);

  const useGps = useCallback(() => {
    if (!navigator.geolocation) setError(GEO_ERROR);
    else setTracking(true);
  }, []);

  const connect = useCallback(
    async (fresh: boolean) => {
      const id = ++attempt.current;
      setBusy(true);
      setError(null);
      try {
        if (fresh || !positionRef.current) {
          const point = await currentPosition().catch(() => null);
          if (id !== attempt.current) return;
          if (!point) return setError(GEO_ERROR);
          positionRef.current = point;
          setPosition(point);
        }
        setTracking(true);
        await announce();
        if (id === attempt.current) setOnline(true);
      } catch {
        // повідомлення вже в error
      } finally {
        if (id === attempt.current) setBusy(false);
      }
    },
    [announce],
  );

  const locate = useCallback(() => connect(true), [connect]);
  const goOnline = useCallback(() => connect(false), [connect]);

  const goOffline = useCallback(async () => {
    attempt.current += 1;
    setOnline(false); // пінги припиняються одразу, навіть якщо запит не дійде
    setTracking(false);
    setBusy(true);
    try {
      await executorApi.offline();
      setError(null);
    } catch (err) {
      setError(`${errorMessage(err)}. Без пінгів ви зникнете з пошуку за 30 с.`);
    } finally {
      setBusy(false);
    }
  }, []);

  const value = useMemo(
    () => ({ online, busy, error, position, tracking, useGps, locate, goOnline, goOffline }),
    [online, busy, error, position, tracking, useGps, locate, goOnline, goOffline],
  );
  return <PresenceContext.Provider value={value}>{children}</PresenceContext.Provider>;
}
