/** PING_LOCATION, NEW_NEARBY_ORDER, ORDER_TAKEN на реальних PostgreSQL і Redis (`docker compose up -d`). */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionKey } from '../auth/session.repository.js';
import { redis } from '../../shared/redis/client.js';
import {
  ADDRESS,
  app,
  createCustomer,
  createExecutor,
  createUser,
  HERE,
  orderPayload,
  post,
  setupIntegration,
  type TestUser,
} from '../../test/int-helpers.js';

setupIntegration();

beforeEach(async () => {
  await redis.del('geo:executors'); // тестова Redis DB 15
});

interface Event {
  type: string;
  payload: Record<string, unknown>;
}

async function connect(user: TestUser) {
  const socket = await app.injectWS(`/ws/v1?token=${user.token}`);
  const events: Event[] = [];
  socket.on('message', (data: unknown) => events.push(JSON.parse(String(data))));
  const closed = new Promise<number>((resolve) => socket.on('close', (code: number) => resolve(code)));
  const ofType = (type: string) => events.filter((e) => e.type === type);
  const send = (message: unknown) => socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  return { socket, events, ofType, send, closed };
}

/** Час на асинхронну обробку там, де очікується, що нічого не станеться. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

async function online(user: TestUser, coords: { lat: number; lng: number } = HERE) {
  const res = await app.inject({
    method: 'PUT',
    url: '/api/v1/executor/status',
    headers: user.headers,
    payload: { status: 'ONLINE', ...coords },
  });
  expect(res.statusCode).toBe(200);
}

const NEAR = { lat: HERE.lat + 0.005, lng: HERE.lng }; // ≈ 560 м
const FAR = { lat: HERE.lat + 0.05, lng: HERE.lng }; // ≈ 5,6 км

const ping = (coords: object) => ({ type: 'PING_LOCATION', payload: coords });
const latitudeOf = async (user: TestUser) => {
  const [position] = await redis.geopos('geo:executors', user.guid);
  return position ? Number(position[1]) : null;
};

describe('PING_LOCATION', () => {
  it('оновлює позицію та продовжує TTL онлайн-виконавця', async () => {
    const executor = await createExecutor();
    await online(executor);
    await redis.expire(`executor:online:${executor.guid}`, 5);
    const client = await connect(executor);

    client.send(ping(NEAR));

    await vi.waitFor(async () => expect(await latitudeOf(executor)).toBeCloseTo(NEAR.lat, 4));
    expect(await redis.ttl(`executor:online:${executor.guid}`)).toBeGreaterThan(25);
    client.socket.terminate();
  });

  it('не повертає на лінію офлайн-виконавця', async () => {
    const executor = await createExecutor();
    const client = await connect(executor);

    client.send(ping(HERE));
    await settle();

    expect(await latitudeOf(executor)).toBeNull();
    expect(await redis.exists(`executor:online:${executor.guid}`)).toBe(0);
    client.socket.terminate();
  });

  it('некоректні повідомлення й невідомі типи ігноруються, з\'єднання лишається', async () => {
    const executor = await createExecutor();
    await online(executor);
    const client = await connect(executor);

    for (const message of [
      'не json',
      { type: 'UNKNOWN', payload: NEAR },
      ping({ lat: 91, lng: 30 }),
      ping({ lat: '50.4', lng: 30 }),
      ping({ lat: NEAR.lat }),
    ]) {
      client.send(message);
      await settle();
    }

    expect(await latitudeOf(executor)).toBeCloseTo(HERE.lat, 4);
    expect(client.events).toEqual([]);
    expect(client.socket.readyState).toBe(1);
    client.socket.terminate();
  });

  it('без can_execute пінг не діє, навіть якщо ключ активності існує', async () => {
    const user = await createUser();
    await redis.set(`executor:online:${user.guid}`, '1', 'EX', 30);
    const client = await connect(user);

    client.send(ping(HERE));
    await settle();

    expect(await latitudeOf(user)).toBeNull();
    client.socket.terminate();
  });

  it('сесія спливла після handshake → з\'єднання закривається (1008)', async () => {
    const executor = await createExecutor();
    await online(executor);
    const client = await connect(executor);
    await redis.del(sessionKey(executor.tokenHash));

    client.send(ping(NEAR));

    expect(await client.closed).toBe(1008);
    expect(await latitudeOf(executor)).toBeCloseTo(HERE.lat, 4);
  });
});

describe('NEW_NEARBY_ORDER та ORDER_TAKEN', () => {
  async function neighbourhood() {
    // Замовник теж виконавець на лінії поруч: власних подій отримувати не повинен
    const customer = await createUser({ canExecute: true, phone: '+380671234567', phoneVerified: true });
    const [first, second, far, expired] = [
      await createExecutor(),
      await createExecutor(),
      await createExecutor(),
      await createExecutor(),
    ];
    await online(customer);
    await online(first);
    await online(second, NEAR);
    await online(far, FAR);
    await online(expired);
    await redis.del(`executor:online:${expired.guid}`);

    const clients = {
      customer: await connect(customer),
      first: await connect(first),
      second: await connect(second),
      far: await connect(far),
      expired: await connect(expired),
    };
    const close = () => Object.values(clients).forEach((c) => c.socket.terminate());
    return { customer, first, second, clients, close };
  }

  it('нове доручення бачать лише онлайн-виконавці в 2 км, без адреси та PII', async () => {
    const { customer, clients, close } = await neighbourhood();
    const key = randomUUID();
    const id: string = (await post(customer, '/orders', orderPayload(), key)).json().id;

    await vi.waitFor(() => {
      expect(clients.first.ofType('NEW_NEARBY_ORDER')).toHaveLength(1);
      expect(clients.second.ofType('NEW_NEARBY_ORDER')).toHaveLength(1);
    });
    await post(customer, '/orders', orderPayload(), key); // повтор не дублює подію
    await settle();

    const [event] = clients.second.ofType('NEW_NEARBY_ORDER');
    expect(event!.payload).toEqual({
      order_id: id,
      category: 'DELIVERY',
      reward_amount: 15_000,
      distance_meters: expect.any(Number),
    });
    expect(event!.payload.distance_meters).toBeGreaterThan(400);
    expect(event!.payload.distance_meters).toBeLessThan(700);
    expect(JSON.stringify(clients.second.events)).not.toContain(ADDRESS);
    expect(clients.first.ofType('NEW_NEARBY_ORDER')).toHaveLength(1);
    for (const client of [clients.customer, clients.far, clients.expired]) {
      expect(client.ofType('NEW_NEARBY_ORDER')).toEqual([]);
    }
    close();
  });

  it('після accept решта поблизу отримує ORDER_TAKEN один раз', async () => {
    const { customer, first, second, clients, close } = await neighbourhood();
    const id: string = (await post(customer, '/orders', orderPayload())).json().id;

    const key = randomUUID();
    expect((await post(first, `/orders/${id}/accept`, undefined, key)).statusCode).toBe(200);
    await vi.waitFor(() => expect(clients.second.ofType('ORDER_TAKEN')).toHaveLength(1));
    await post(first, `/orders/${id}/accept`, undefined, key);
    expect((await post(second, `/orders/${id}/accept`)).statusCode).toBe(409);
    await settle();

    expect(clients.second.ofType('ORDER_TAKEN')).toEqual([{ type: 'ORDER_TAKEN', payload: { order_id: id } }]);
    for (const client of [clients.customer, clients.first, clients.far, clients.expired]) {
      expect(client.ofType('ORDER_TAKEN')).toEqual([]);
    }
    close();
  });

  it('збій пошуку поблизу не впливає на створення замовлення', async () => {
    await redis.set('geo:executors', 'не геоіндекс'); // GEOSEARCH поверне WRONGTYPE
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await post(await createCustomer(), '/orders', orderPayload());

    expect(res.statusCode).toBe(201);
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    log.mockRestore();
    await redis.del('geo:executors');
  });
});
