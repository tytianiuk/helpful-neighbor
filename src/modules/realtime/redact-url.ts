/** `/ws/v1?token=...` містить сесійний токен — у логах його значення маскується. */
export const redactUrlToken = (url: string): string => url.replace(/([?&]token=)[^&#]*/gi, '$1[Redacted]');
