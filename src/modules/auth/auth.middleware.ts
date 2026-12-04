import type { FastifyInstance, FastifyRequest } from 'fastify';
import { hashSessionToken } from '../../shared/crypto/pii.js';
import { AppError } from '../../shared/errors/app-error.js';
import { usersRepository } from '../users/users.repository.js';
import { sessionRepository } from './session.repository.js';

export type UserRole = 'CUSTOMER' | 'EXECUTOR' | 'MODERATOR';

export interface AuthContext {
  userGuid: string;
  tokenHash: string;
  /** Найвища роль: MODERATOR > EXECUTOR (can_execute) > CUSTOMER. */
  role: UserRole;
  canExecute: boolean;
  isModerator: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext;
  }
}

const BEARER_RE = /^Bearer\s+(\S+)$/i;

/** Викликати один раз у app.ts до реєстрації роутів. */
export function registerAuthContext(app: FastifyInstance): void {
  app.decorateRequest('auth', null as unknown as AuthContext);
}

/** preHandler: перевіряє `Authorization: Bearer <token>` у Redis і заповнює request.auth. */
export async function authenticate(request: FastifyRequest): Promise<void> {
  const header = request.headers.authorization;
  const match = header ? BEARER_RE.exec(header) : null;
  if (!match?.[1]) {
    throw new AppError('UNAUTHORIZED', 'Відсутній або некоректний заголовок Authorization');
  }

  request.auth = await resolveSession(match[1]);
}

/** Спільна перевірка токена для REST і WebSocket. */
export async function resolveSession(token: string): Promise<AuthContext> {
  const tokenHash = hashSessionToken(token);
  const session = await sessionRepository.find(tokenHash);
  if (!session) {
    throw new AppError('UNAUTHORIZED', 'Сесія недійсна або прострочена');
  }

  return {
    userGuid: session.userGuid,
    tokenHash,
    role: session.isModerator ? 'MODERATOR' : session.canExecute ? 'EXECUTOR' : 'CUSTOMER',
    canExecute: session.canExecute,
    isModerator: session.isModerator,
  };
}

/**
 * Телефон підтверджується вебхуком, який не знає токенів сесій, тому закешоване
 * can_execute = FALSE звіряється з БД і за потреби оновлюється в сесії.
 */
async function refreshCanExecute(auth: AuthContext): Promise<boolean> {
  const user = await usersRepository.findUserById(auth.userGuid);
  if (!user?.can_execute || user.is_anonymized) return false;
  await sessionRepository.updateCanExecute(auth.tokenHash, true);
  auth.canExecute = true;
  if (auth.role === 'CUSTOMER') auth.role = 'EXECUTOR';
  return true;
}

/**
 * Фабрика preHandler для перевірки ролі (застосовувати ПІСЛЯ authenticate):
 * - MODERATOR → потрібен is_moderator, інакше 403 FORBIDDEN;
 * - EXECUTOR  → потрібен can_execute, інакше 422 EXECUTOR_NOT_VERIFIED;
 * - CUSTOMER  → достатньо автентифікації.
 */
export function requireRole(role: UserRole) {
  return async function roleGuard(request: FastifyRequest): Promise<void> {
    const auth = request.auth;
    if (!auth) {
      throw new AppError('UNAUTHORIZED', 'Потрібна автентифікація');
    }
    if (role === 'MODERATOR' && !auth.isModerator) {
      throw new AppError('FORBIDDEN', 'Недостатньо прав');
    }
    if (role === 'EXECUTOR' && !auth.canExecute && !(await refreshCanExecute(auth))) {
      throw new AppError('EXECUTOR_NOT_VERIFIED', 'Підтвердіть номер телефону, щоб вийти на лінію');
    }
  };
}