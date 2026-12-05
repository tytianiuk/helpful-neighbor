import { z } from 'zod';
import { env } from '../../config/env.js';

/** nfr.md §2: адреса отримується з затримкою до 1 с. */
export const GEOCODER_TIMEOUT_MS = 1_000;
const MAX_ADDRESS_LENGTH = 255;
// Без персональних даних; правила Nominatim вимагають ідентифікувати застосунок
const USER_AGENT = 'helpful-neighbor-mvp';

const part = z.string().optional();
// Точка без адреси приходить як { error } без поля address
const responseSchema = z.object({
  address: z
    .object({ road: part, pedestrian: part, footway: part, house_number: part, city: part, town: part, village: part })
    .optional(),
});

/** «Вулиця, будинок, населений пункт»; без вулиці адреса марна. */
function formatAddress({ address }: z.infer<typeof responseSchema>): string | null {
  if (!address) return null;
  const street = address.road ?? address.pedestrian ?? address.footway;
  if (!street) return null;
  return [street, address.house_number, address.city ?? address.town ?? address.village]
    .filter(Boolean)
    .join(', ')
    .slice(0, MAX_ADDRESS_LENGTH);
}

/** Зворотне геокодування через OpenStreetMap Nominatim (ADR_014). */
export class NominatimClient {
  constructor(
    private readonly baseUrl: string = env.GEOCODER_URL,
    private readonly fetchFn: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  get enabled(): boolean {
    return this.baseUrl !== '';
  }

  /** `null` — адреси немає; збій мережі чи провайдера кидає помилку. */
  async reverse(lat: number, lng: number): Promise<string | null> {
    const query = new URLSearchParams({
      format: 'jsonv2',
      addressdetails: '1',
      zoom: '18',
      'accept-language': 'uk',
      lat: String(lat),
      lon: String(lng),
    });
    const response = await this.fetchFn(`${this.baseUrl.replace(/\/$/, '')}/reverse?${query}`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(GEOCODER_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Геокодер відповів ${response.status}`);
    return formatAddress(responseSchema.parse(await response.json()));
  }
}

export const nominatimClient = new NominatimClient();
