import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { AppError } from '../../shared/errors/app-error.js';
import { resolveSession } from '../auth/auth.middleware.js';
import { usersRepository } from '../users/users.repository.js';
import { connectionHub } from './connection-hub.js';
import { handleClientMessage } from './location-ping.js';

/** Виконується до upgrade: без чинної сесії handshake відхиляється з 401. */
async function authenticateSocket(request: FastifyRequest): Promise<void> {
  const { token } = request.query as { token?: unknown };
  if (typeof token !== 'string' || !token) {
    throw new AppError('UNAUTHORIZED', 'Відсутній параметр token');
  }
  const auth = await resolveSession(token);
  const user = await usersRepository.findUserById(auth.userGuid);
  if (!user || user.is_anonymized) {
    throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
  }
  request.auth = auth;
}

export const realtimeRoutes: FastifyPluginAsync = async (app) => {
  app.get('/ws/v1', { websocket: true, preValidation: authenticateSocket }, (socket, request) => {
    const { userGuid, tokenHash } = request.auth;
    connectionHub.add(userGuid, tokenHash, socket);
    socket.on('close', () => connectionHub.remove(userGuid, socket));
    let busy = false; // поки пінг обробляється, наступні відкидаються: черга не накопичується
    socket.on('message', (data: unknown) => {
      if (busy) return;
      busy = true;
      void handleClientMessage(String(data), request.auth)
        .catch((err: unknown) => request.log.error({ err }, 'WebSocket: не вдалося обробити повідомлення'))
        .finally(() => {
          busy = false;
        });
    });
    socket.on('error', (err: Error) => request.log.warn({ err }, "WebSocket: помилка з'єднання"));
  });
};
