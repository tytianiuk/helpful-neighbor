import { describe, expect, it } from 'vitest';
import { distanceMeters } from './distance';

describe('distanceMeters', () => {
  it('нуль для тієї самої точки; КПІ — Хрещатик близько 4,7 км', () => {
    const kpi = { lat: 50.4488, lng: 30.4572 };
    const khreshchatyk = { lat: 50.4474, lng: 30.5228 };
    expect(distanceMeters(kpi, kpi)).toBe(0);
    expect(distanceMeters(kpi, khreshchatyk)).toBeGreaterThan(4_600);
    expect(distanceMeters(kpi, khreshchatyk)).toBeLessThan(4_700);
  });
});
