import { describe, expect, it, vi } from 'vitest';
import { GeoService } from './geo.service.js';
import type { GeoRateLimitRepository } from './geo-rate-limit.repository.js';
import { NominatimClient } from './nominatim.client.js';

const USER = '550e8400-e29b-41d4-a716-446655440000';
const POINT = { lat: 50.4501, lng: 30.5234 };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function setup(options: { response?: () => Promise<Response>; baseUrl?: string; upstreamFree?: boolean } = {}) {
  const {
    response = async () => json({ address: { road: 'вулиця Хрещатик', house_number: '22', city: 'Київ' } }),
    baseUrl = 'http://geocoder.test',
    upstreamFree = true,
  } = options;
  const fetchFn = vi.fn<typeof fetch>(response);
  const limits = {
    consumeUser: vi.fn(async () => undefined),
    tryAcquireUpstream: vi.fn(async () => upstreamFree),
  };
  const onFailure = vi.fn();
  const service = new GeoService(new NominatimClient(baseUrl, fetchFn), limits as unknown as GeoRateLimitRepository);
  return { fetchFn, limits, onFailure, reverse: () => service.reverse(USER, POINT, onFailure) };
}

describe('зворотне геокодування', () => {
  it('складає адресу з вулиці, будинку та міста; запит без персональних даних', async () => {
    const { reverse, fetchFn, limits } = setup();
    await expect(reverse()).resolves.toEqual({ address: 'вулиця Хрещатик, 22, Київ' });
    expect(limits.consumeUser).toHaveBeenCalledWith(USER);

    const [url, init] = fetchFn.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.origin + parsed.pathname).toBe('http://geocoder.test/reverse');
    expect(parsed.searchParams.get('lat')).toBe('50.4501');
    expect(parsed.searchParams.get('lon')).toBe('30.5234');
    expect(parsed.searchParams.get('accept-language')).toBe('uk');
    expect(String(url)).not.toContain(USER);
    expect(init!.headers).toEqual({ 'User-Agent': 'helpful-neighbor-mvp' });
    expect(init!.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ['точка без адреси', { error: 'Unable to geocode' }],
    ['адреса без вулиці', { address: { city: 'Київ' } }],
  ])('%s — null', async (_name, body) => {
    const { reverse, onFailure } = setup({ response: async () => json(body) });
    await expect(reverse()).resolves.toEqual({ address: null });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it.each([
    ['відповідь 503', async () => json({}, 503), 'Error'],
    ['тайм-аут', () => Promise.reject(new DOMException('timeout', 'TimeoutError')), 'TimeoutError'],
    ['не JSON', async () => new Response('<html>'), 'SyntaxError'],
  ])('%s — null, у лог лише назва помилки', async (_name, response, reason) => {
    const { reverse, onFailure } = setup({ response });
    await expect(reverse()).resolves.toEqual({ address: null });
    expect(onFailure).toHaveBeenCalledWith(reason);
  });

  it('вичерпаний спільний ліміт — провайдер не викликається', async () => {
    const { reverse, fetchFn } = setup({ upstreamFree: false });
    await expect(reverse()).resolves.toEqual({ address: null });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('порожній GEOCODER_URL вимикає геокодер', async () => {
    const { reverse, fetchFn } = setup({ baseUrl: '' });
    await expect(reverse()).resolves.toEqual({ address: null });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
