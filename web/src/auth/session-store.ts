import type { LoginResult, SessionUser } from '../api/types';

/** Лише токен і прапорці ролей: жодних PII. */
export interface Session {
  token: string;
  expiresAt: number;
  user: SessionUser;
}

const KEY = 'nh.session';
const listeners = new Set<() => void>();

function read(): Session | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const session = JSON.parse(raw) as Session;
    return session.token && session.expiresAt > Date.now() ? session : null;
  } catch {
    return null;
  }
}

let current: Session | null = read();
const notify = () => listeners.forEach((listener) => listener());

function set(next: Session | null): void {
  current = next;
  if (next) localStorage.setItem(KEY, JSON.stringify(next));
  else localStorage.removeItem(KEY);
  notify();
}

// Вхід або вихід в іншій вкладці
window.addEventListener('storage', (event) => {
  if (event.key !== KEY && event.key !== null) return;
  current = read();
  notify();
});

export const sessionStore = {
  get: (): Session | null => current,
  start(result: LoginResult): void {
    const { user_guid, can_execute, is_moderator } = result.user;
    set({
      token: result.session_token,
      expiresAt: Date.now() + result.expires_in * 1000,
      user: { user_guid, can_execute, is_moderator },
    });
  },
  /** Приймає й повний профіль: зберігаються лише прапорці ролей. */
  updateUser({ user_guid, can_execute, is_moderator }: SessionUser): void {
    if (!current || current.user.user_guid !== user_guid) return;
    if (current.user.can_execute === can_execute && current.user.is_moderator === is_moderator) return;
    set({ ...current, user: { user_guid, can_execute, is_moderator } });
  },
  clear: (): void => set(null),
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
