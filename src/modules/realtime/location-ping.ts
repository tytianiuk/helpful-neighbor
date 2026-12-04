import { z } from 'zod';
import { AppError } from '../../shared/errors/app-error.js';
import type { AuthContext } from '../auth/auth.middleware.js';
import { sessionRepository } from '../auth/session.repository.js';
import { locationSchema } from '../orders/orders.schemas.js';
import { presenceService } from '../orders/presence.service.js';
import { connectionHub } from './connection-hub.js';

const clientMessageSchema = z.object({ type: z.literal('PING_LOCATION'), payload: locationSchema });

function parseMessage(raw: string) {
  try {
    return clientMessageSchema.safeParse(JSON.parse(raw)).data;
  } catch {
    return undefined;
  }
}

/**
 * Вхідні повідомлення /ws/v1 (лише PING_LOCATION). Некоректні, невідомі та пінги без права
 * бути на лінії мовчки ігноруються: подій помилок у протоколі немає.
 */
export async function handleClientMessage(raw: string, auth: AuthContext): Promise<void> {
  const message = parseMessage(raw);
  if (!message) return;

  // Сесія могла спливти вже після handshake
  if (!(await sessionRepository.find(auth.tokenHash))) {
    connectionHub.disconnectSession(auth.userGuid, auth.tokenHash);
    return;
  }

  try {
    await presenceService.pingLocation(auth.userGuid, message.payload.lat, message.payload.lng);
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
  }
}
