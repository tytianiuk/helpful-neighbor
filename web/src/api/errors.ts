/** Відповідь сервера у форматі { error: { code, message, details } }. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Тимчасовий збій: запит можна повторити пізніше з тим самим Idempotency-Key. */
export class RetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableError';
  }
}

/** Відповіді немає: офлайн, обрив або тайм-аут. */
export class NetworkError extends RetryableError {
  constructor(message = "Немає зв'язку з сервером") {
    super(message);
    this.name = 'NetworkError';
  }
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof RetryableError) return true;
  return error instanceof ApiError && (error.status >= 500 || error.status === 408 || error.status === 429);
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const retryAfter = error.details.retry_after;
    return typeof retryAfter === 'number' ? `${error.message} (через ${retryAfter} с)` : error.message;
  }
  return error instanceof Error ? error.message : 'Невідома помилка';
}
