import type { FastifyError, FastifyInstance } from 'fastify';
import { ZodError } from 'zod';

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'PAYMENT_HOLD_FAILED'
  | 'FORBIDDEN'
  | 'PHONE_NOT_VERIFIED'
  | 'NOT_FOUND'
  | 'INVALID_STATE_TRANSITION'
  | 'EXECUTOR_NOT_VERIFIED'
  | 'ORDER_ALREADY_TAKEN'
  | 'PHONE_ALREADY_USED'
  | 'ACTIVE_DISPUTE_EXISTS'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  PAYMENT_HOLD_FAILED: 402,
  FORBIDDEN: 403,
  PHONE_NOT_VERIFIED: 403,
  NOT_FOUND: 404,
  INVALID_STATE_TRANSITION: 409,
  ORDER_ALREADY_TAKEN: 409,
  PHONE_ALREADY_USED: 409,
  ACTIVE_DISPUTE_EXISTS: 409,
  EXECUTOR_NOT_VERIFIED: 422,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
};

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = STATUS_BY_CODE[code];
    this.details = details;
  }
}

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details: Record<string, unknown>;
  };
}

function body(code: ErrorCode, message: string, details: Record<string, unknown> = {}): ErrorBody {
  return { error: { code, message, details } };
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((_request, reply) => {
    void reply.status(404).send(body('NOT_FOUND', 'Ресурс не знайдено'));
  });

  app.setErrorHandler((error: unknown, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send(body(error.code, error.message, error.details));
    }

    if (error instanceof ZodError) {
      return reply.status(400).send(
        body('VALIDATION_ERROR', 'Некоректний формат полів', {
          issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        }),
      );
    }

    const fastifyError = error as FastifyError;

    if (fastifyError.validation) {
      return reply.status(400).send(
        body('VALIDATION_ERROR', 'Некоректний формат полів', { issues: fastifyError.validation }),
      );
    }

    const status = fastifyError.statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const code: ErrorCode =
        status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND' : 'VALIDATION_ERROR';
      return reply.status(status).send(body(code, fastifyError.message));
    }

    request.log.error({ err: error }, 'Необроблена помилка');
    return reply.status(500).send(body('INTERNAL_ERROR', 'Внутрішня помилка сервера'));
  });
}
