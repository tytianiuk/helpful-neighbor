import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/errors';
import { sessionStore } from '../auth/session-store';
import { apiError, mockFetch, signIn, USER, type Call, type Reply } from '../test/helpers';
import { clearLocalData, db } from './db';
import { MutationQueue } from './queue';

const ORDER = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const OTHER = 'b2c3d4e5-f6a7-8901-bcde-f12345678901';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let queue: MutationQueue;

beforeEach(async () => {
  await clearLocalData();
  signIn();
  queue = new MutationQueue();
});
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStore.clear();
});

const stored = async () => (await db()).getAll('mutations');
const keys = (calls: Call[]) => calls.map((c) => c.headers['Idempotency-Key']);

describe('офлайн-черга', () => {
  it('без мережі зберігає дію з UUIDv4 і відправляє з тим самим ключем', async () => {
    let online = false;
    const calls = mockFetch(() => (online ? { body: { status: 'IN_PROGRESS' } } : 'network-error'));

    await expect(queue.submit({ orderId: ORDER, action: 'start' })).resolves.toEqual({ status: 'queued' });
    expect((await stored())[0]).toMatchObject({ action: 'start', state: 'pending', userGuid: USER });

    online = true;
    await queue.flush();

    expect(await stored()).toHaveLength(0);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.path).toBe(`/orders/${ORDER}/start`);
    expect(keys(calls)[0]).toMatch(UUID_V4);
    expect(keys(calls)[1]).toBe(keys(calls)[0]);
    expect(calls[0]!.headers.Authorization).toBe('Bearer sec_test');
    expect(calls[0]!.headers['Content-Type']).toBeUndefined();
  });

  it.each(['accept', 'start', 'confirm', 'cancel'] as const)('%s іде на свій ендпоінт з ключем', async (action) => {
    const calls = mockFetch(() => ({ body: {} }));
    await expect(queue.submit({ orderId: ORDER, action })).resolves.toMatchObject({ status: 'sent' });
    expect(calls[0]).toMatchObject({ method: 'POST', path: `/orders/${ORDER}/${action}` });
    expect(keys(calls)[0]).toMatch(UUID_V4);
  });

  it('dispute передає причину', async () => {
    const calls = mockFetch(() => ({ status: 201, body: {} }));
    await queue.submit({ orderId: ORDER, action: 'dispute', reason: 'інший товар' });
    expect(calls[0]!.body).toEqual({ reason: 'інший товар' });
  });

  it('переживає перезапуск застосунку з тим самим ключем', async () => {
    let online = false;
    const calls = mockFetch(() => (online ? { body: {} } : 'network-error'));
    await queue.submit({ orderId: ORDER, action: 'confirm' });

    online = true;
    await new MutationQueue().flush();

    expect(keys(calls)[1]).toBe(keys(calls)[0]);
    expect(await stored()).toHaveLength(0);
  });

  it('повторне натискання не створює другий ключ', async () => {
    mockFetch(() => 'network-error');
    await queue.submit({ orderId: ORDER, action: 'start' });
    await queue.submit({ orderId: ORDER, action: 'start' });
    expect(await stored()).toHaveLength(1);
  });

  it('5xx лишає дію в черзі, не випереджаючи її в межах замовлення', async () => {
    let broken = true;
    const calls = mockFetch((call) =>
      broken && call.path.includes(ORDER) ? apiError(500, 'INTERNAL_ERROR') : { body: {} },
    );
    await queue.enqueue({ orderId: ORDER, action: 'start' });
    await queue.enqueue({ orderId: ORDER, action: 'cancel' });
    await queue.enqueue({ orderId: OTHER, action: 'confirm' });
    await queue.flush();

    // Інше замовлення не блокується
    expect(calls.map((c) => c.path)).toEqual([`/orders/${ORDER}/start`, `/orders/${OTHER}/confirm`]);
    expect(await stored()).toHaveLength(2);

    broken = false;
    await queue.flush();
    expect(calls.slice(2).map((c) => c.path)).toEqual([`/orders/${ORDER}/start`, `/orders/${ORDER}/cancel`]);
    expect(await stored()).toHaveLength(0);
  });

  it('429 повторюється', async () => {
    mockFetch(() => apiError(429, 'RATE_LIMITED'));
    await expect(queue.submit({ orderId: ORDER, action: 'start' })).resolves.toEqual({ status: 'queued' });
  });

  it('відмову сервера одразу віддає тому, хто натиснув, і не зберігає', async () => {
    mockFetch(() => apiError(409, 'ORDER_ALREADY_TAKEN'));
    await expect(queue.submit({ orderId: ORDER, action: 'accept' })).rejects.toMatchObject({
      code: 'ORDER_ALREADY_TAKEN',
      status: 409,
    });
    expect(await stored()).toHaveLength(0);
  });

  it('відкладена відмова лишається видимою та блокує наступні дії замовлення', async () => {
    let reply: Reply = 'network-error';
    const calls = mockFetch(() => reply);
    await queue.submit({ orderId: ORDER, action: 'start' });
    await queue.enqueue({ orderId: ORDER, action: 'cancel' });

    reply = apiError(409, 'INVALID_STATE_TRANSITION');
    await queue.flush();
    await queue.flush();

    expect(queue.getSnapshot()).toMatchObject([
      { action: 'start', state: 'failed', error: { code: 'INVALID_STATE_TRANSITION' } },
      { action: 'cancel', state: 'pending' },
    ]);
    expect(calls.filter((c) => c.path.endsWith('/cancel'))).toHaveLength(0);

    await queue.dismiss(queue.getSnapshot()[0]!.seq);
    expect(await stored()).toHaveLength(0);
  });

  it('401 ставить чергу на паузу: чужий акаунт її не відправляє, власник — так', async () => {
    let reply: Reply = apiError(401, 'UNAUTHORIZED');
    const calls = mockFetch(() => reply);
    await expect(queue.submit({ orderId: ORDER, action: 'confirm' })).resolves.toEqual({ status: 'queued' });
    expect(sessionStore.get()).toBeNull();

    reply = { body: {} };
    signIn('99887766-5544-3322-1100-ffeeddccbbaa', 'sec_other');
    await queue.flush();
    expect(calls).toHaveLength(1);

    signIn(USER, 'sec_again');
    await queue.flush();
    expect(calls).toHaveLength(2);
    expect(keys(calls)[1]).toBe(keys(calls)[0]);
  });

  it('без сесії не приймає нових дій', async () => {
    sessionStore.clear();
    await expect(queue.enqueue({ orderId: ORDER, action: 'start' })).rejects.toBeInstanceOf(ApiError);
  });
});

describe('фотозвіт у черзі (ADR_005, ADR_010)', () => {
  const photo = () => ({ buffer: new Uint8Array([1, 2, 3]).buffer, type: 'image/jpeg' });
  let uploads = 0;

  const target = () => {
    uploads += 1;
    return {
      body: { upload_url: `http://s3.test/${uploads}`, s3_key: `reports/${ORDER}/${uploads}.jpg`, expires_in: 300 },
    };
  };
  const route = (overrides: (call: Call) => Reply | undefined) =>
    mockFetch((call) => overrides(call) ?? (call.path.endsWith('/upload-url') ? target() : { body: {} }));
  const completes = (calls: Call[]) => calls.filter((c) => c.path.endsWith('/complete'));
  const puts = (calls: Call[]) => calls.filter((c) => c.method === 'PUT');

  beforeEach(() => {
    uploads = 0;
  });

  it('офлайн: start і complete відправляються по черзі після відновлення', async () => {
    let online = false;
    const calls = route(() => (online ? undefined : 'network-error'));
    await queue.submit({ orderId: ORDER, action: 'start' });
    await queue.submit({ orderId: ORDER, action: 'complete', photo: photo() });
    calls.length = 0;

    online = true;
    await queue.flush();

    expect(calls.map((c) => c.path)).toEqual([
      `/orders/${ORDER}/start`,
      `/orders/${ORDER}/upload-url`,
      'http://s3.test/1',
      `/orders/${ORDER}/complete`,
    ]);
    expect(calls[2]!.headers['Content-Type']).toBe('image/jpeg');
    expect(calls[3]!.body).toEqual({ s3_key: `reports/${ORDER}/1.jpg` });
    expect(await stored()).toHaveLength(0);
  });

  it('прострочене посилання (403 від S3): береться нове', async () => {
    let expired = true;
    const calls = route((call) => (call.method === 'PUT' && expired ? { status: 403 } : undefined));
    await queue.submit({ orderId: ORDER, action: 'complete', photo: photo() });
    expired = false;
    await queue.flush();

    expect(puts(calls).map((c) => c.path)).toEqual(['http://s3.test/1', 'http://s3.test/2']);
    expect(completes(calls)).toHaveLength(1);
    expect(completes(calls)[0]!.body).toEqual({ s3_key: `reports/${ORDER}/2.jpg` });
  });

  it('загублена відповідь complete: той самий ключ і s3_key, без повторного завантаження', async () => {
    let lost = true;
    const calls = route((call) => (call.path.endsWith('/complete') && lost ? 'network-error' : undefined));
    await queue.submit({ orderId: ORDER, action: 'complete', photo: photo() });
    lost = false;
    await queue.flush();

    expect(uploads).toBe(1);
    expect(puts(calls)).toHaveLength(1);
    const [first, second] = completes(calls);
    expect(second!.body).toEqual(first!.body);
    expect(second!.headers['Idempotency-Key']).toBe(first!.headers['Idempotency-Key']);
  });

  it('FILE_NOT_FOUND: фото завантажується заново з тим самим ключем', async () => {
    let missing = true;
    const calls = route((call) => {
      if (!call.path.endsWith('/complete') || !missing) return undefined;
      missing = false;
      return apiError(400, 'VALIDATION_ERROR', { reason: 'FILE_NOT_FOUND' });
    });
    await queue.submit({ orderId: ORDER, action: 'complete', photo: photo() });
    await queue.flush();

    expect(uploads).toBe(2);
    expect(keys(completes(calls))[1]).toBe(keys(completes(calls))[0]);
    expect(await stored()).toHaveLength(0);
  });

  it('постійний FILE_NOT_FOUND не повторюється нескінченно', async () => {
    route((call) =>
      call.path.endsWith('/complete') ? apiError(400, 'VALIDATION_ERROR', { reason: 'FILE_NOT_FOUND' }) : undefined,
    );
    await queue.enqueue({ orderId: ORDER, action: 'complete', photo: photo() });
    for (let i = 0; i < 4; i += 1) await queue.flush();

    expect(uploads).toBe(3);
    expect(queue.getSnapshot()[0]!.state).toBe('failed');
  });
});
