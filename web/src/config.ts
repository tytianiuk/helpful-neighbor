const apiUrl = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:3000';

/** Порожній VITE_API_URL — бекенд на тому самому origin (reverse proxy). */
export const API_ORIGIN = (apiUrl || window.location.origin).replace(/\/+$/, '');
export const API_BASE = `${API_ORIGIN}/api/v1`;
export const WS_URL = `${API_ORIGIN.replace(/^http/, 'ws')}/ws/v1`;

export const GOOGLE_CLIENT_ID = (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined) ?? '';

/** Поле ID Token та mock-кнопка Telegram; у production-збірці відсутні. */
export const DEV_TOOLS = import.meta.env.DEV;

/** PING_LOCATION кожні 10 с (TTL присутності — 30 с). */
export const PING_INTERVAL_MS = 10_000;
