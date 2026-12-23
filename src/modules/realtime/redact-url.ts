/**
 * У логах маскуються сесійний токен (`/ws/v1?token=...`) та координати точки,
 * яку замовник обирає для доручення (`/geo/reverse?...`, ADR_014).
 */
export const redactUrlToken = (url: string): string =>
  url.replace(/([?&]token=)[^&#]*/gi, '$1[Redacted]').replace(/(\/geo\/reverse\/?)\?.*$/i, '$1?[Redacted]');
