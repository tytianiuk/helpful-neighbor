import { redis } from './client.js';

// INCR і EXPIRE атомарно, щоб лічильник не лишився без TTL.
const HIT_LUA = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return {count, redis.call('TTL', KEYS[1])}
`;

/** Фіксоване вікно: номер запиту в ньому та секунди до його кінця. */
export async function hitFixedWindow(key: string, windowSeconds: number): Promise<{ count: number; retryAfter: number }> {
  const [count, retryAfter] = (await redis.eval(HIT_LUA, 1, key, windowSeconds)) as [number, number];
  return { count, retryAfter };
}
