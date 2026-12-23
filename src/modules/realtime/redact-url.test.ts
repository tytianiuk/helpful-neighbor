import { describe, expect, it } from 'vitest';
import { redactUrlToken } from './redact-url.js';

describe('redactUrlToken', () => {
  it('маскує token і не чіпає решту URL', () => {
    expect(redactUrlToken('/ws/v1?token=sec_abc123')).toBe('/ws/v1?token=[Redacted]');
    expect(redactUrlToken('/ws/v1?a=1&Token=sec_abc&b=2')).toBe('/ws/v1?a=1&Token=[Redacted]&b=2');
    expect(redactUrlToken('/api/v1/orders/nearby?lat=50.4&lng=30.5')).toBe('/api/v1/orders/nearby?lat=50.4&lng=30.5');
  });
});

describe('redactUrlToken: геокодування', () => {
  it('маскує всі параметри /geo/reverse (координати доручення)', () => {
    expect(redactUrlToken('/api/v1/geo/reverse?lat=50.4501&lng=30.5234')).toBe('/api/v1/geo/reverse?[Redacted]');
  });
});
