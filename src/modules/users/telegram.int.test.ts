/** Повний потік підтвердження телефону в mock-режимі на реальних PostgreSQL і Redis (`docker compose up -d`). */
import { describe, expect, it, vi } from 'vitest';
import { sessionKey } from '../auth/session.repository.js';
import { decryptFromBuffer, hashPhone } from '../../shared/crypto/pii.js';
import { pool } from '../../shared/database/pool.js';
import { redis } from '../../shared/redis/client.js';
import { app, createUser, HERE, setupIntegration, type TestUser } from '../../test/int-helpers.js';
import { telegramBotClient, type MockTelegramBotClient } from './telegram-bot.client.js';
import { usersService } from './users.service.js';
import { TelegramPollingWorker } from '../../workers/telegram-polling.worker.js';

setupIntegration();

const bot = telegramBotClient as MockTelegramBotClient;
const sentTo = (chatId: number) => bot.sent.filter((m) => m.chatId === chatId);

let nextChatId = Date.now();
const newChat = () => (nextChatId += 1);

const link = (user: TestUser) =>
  app.inject({ method: 'POST', url: '/api/v1/me/phone/telegram-link', headers: user.headers });

async function webhook(chatId: number, message: object) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/telegram',
    payload: {
      update_id: 1,
      message: { message_id: 1, chat: { id: chatId, type: 'private' }, from: { id: chatId }, ...message },
    },
  });
  return { statusCode: res.statusCode, result: res.json().result as string | undefined };
}

const contact = (chatId: number, phone: string, userId: number = chatId) =>
  webhook(chatId, { contact: { phone_number: phone, first_name: 'Тест', user_id: userId } });

async function start(user: TestUser): Promise<number> {
  const chatId = newChat();
  const { token } = (await link(user)).json();
  expect((await webhook(chatId, { text: `/start ${token}` })).result).toBe('CONTACT_REQUESTED');
  return chatId;
}

async function dbPhone(user: TestUser) {
  const result = await pool.query(
    `SELECT p.phone_enc, p.phone_hash, p.phone_verified, u.can_execute
       FROM pii_profiles p JOIN users u USING (user_guid) WHERE user_guid = $1`,
    [user.guid],
  );
  return result.rows[0]!;
}

const goOnline = (user: TestUser) =>
  app.inject({
    method: 'PUT',
    url: '/api/v1/executor/status',
    headers: user.headers,
    payload: { status: 'ONLINE', ...HERE },
  });

describe('POST /me/phone/telegram-link', () => {
  it('повертає посилання з одноразовим токеном, що живе 5 хвилин', async () => {
    const user = await createUser();
    const res = await link(user);

    expect(res.statusCode).toBe(200);
    const { bot_url, token, expires_in, mock } = res.json();
    expect(mock).toBe(true);
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(bot_url).toBe(`https://t.me/neighbor_helper_bot?start=${token}`);
    expect(expires_in).toBe(300);
    expect(await redis.get(`tg_verify:${token}`)).toBe(user.guid);
    expect(await redis.ttl(`tg_verify:${token}`)).toBeGreaterThan(290);
  });

  it('без сесії → 401; шостий запит за 10 хв → 429 RATE_LIMITED', async () => {
    const anonymous = await app.inject({ method: 'POST', url: '/api/v1/me/phone/telegram-link' });
    expect(anonymous.statusCode).toBe(401);

    const user = await createUser();
    for (let i = 0; i < 5; i += 1) expect((await link(user)).statusCode).toBe(200);
    const limited = await link(user);

    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
    expect(limited.json().error.details.retry_after).toBeGreaterThan(0);
  });
});

describe('/start <token>', () => {
  it('зберігає chat_id → user_guid і просить контакт кнопкою request_contact', async () => {
    const user = await createUser();
    const chatId = await start(user);

    expect(await redis.get(`tg_chat:${chatId}`)).toBe(user.guid);
    expect(await redis.ttl(`tg_chat:${chatId}`)).toBeGreaterThan(290);
    expect(sentTo(chatId).at(-1)!.text).toContain('Вітаємо');
    expect(sentTo(chatId).at(-1)!.replyMarkup).toMatchObject({
      keyboard: [[{ request_contact: true }]],
      resize_keyboard: true,
      one_time_keyboard: true,
    });
  });

  it('токен одноразовий; невідомий або відсутній токен відхиляється', async () => {
    const user = await createUser();
    const { token } = (await link(user)).json();
    await webhook(newChat(), { text: `/start ${token}` });

    const second = newChat();
    for (const text of [`/start ${token}`, '/start unknown', '/start']) {
      expect((await webhook(second, { text })).result).toBe('INVALID_TOKEN');
    }
    expect(await redis.exists(`tg_chat:${second}`)).toBe(0);
  });

  it('груповий чат і сторонній текст ігноруються', async () => {
    const chatId = newChat();
    expect((await webhook(chatId, { text: 'привіт' })).result).toBe('IGNORED');
    expect((await webhook(chatId, { chat: { id: -1, type: 'group' }, text: '/start x' })).result).toBe('IGNORED');
  });
});

describe('message.contact', () => {
  it('успіх: шифрування, phone_hash, can_execute, прибрані ключі, PHONE_VERIFIED', async () => {
    const user = await createUser();
    const socket = await app.injectWS(`/ws/v1?token=${user.token}`);
    const events: unknown[] = [];
    socket.on('message', (data: unknown) => events.push(JSON.parse(String(data))));

    // До підтвердження вийти на лінію не можна
    expect((await goOnline(user)).statusCode).toBe(422);

    const chatId = await start(user);
    // Telegram може віддати номер без «+»
    expect(await contact(chatId, '380671112233')).toEqual({ statusCode: 200, result: 'VERIFIED' });

    const row = await dbPhone(user);
    expect(row.phone_enc.toString('utf8')).not.toContain('380671112233');
    expect(decryptFromBuffer(row.phone_enc)).toBe('+380671112233');
    expect(row.phone_hash).toBe(hashPhone('+380671112233'));
    expect(row).toMatchObject({ phone_verified: true, can_execute: true });
    expect(await redis.exists(`tg_chat:${chatId}`)).toBe(0);
    expect(sentTo(chatId).at(-1)).toMatchObject({
      text: 'Номер телефону успішно підтверджено! Поверніться в застосунок.',
      replyMarkup: { remove_keyboard: true },
    });

    await vi.waitFor(() =>
      expect(events).toEqual([
        { type: 'PHONE_VERIFIED', payload: { phone: '+380*******33', phone_verified: true, can_execute: true } },
      ]),
    );

    // Та сама сесія отримує права виконавця без повторного входу
    expect((await goOnline(user)).statusCode).toBe(200);
    expect(await redis.hget(sessionKey(user.tokenHash), 'can_execute')).toBe('1');
    socket.terminate();
  });

  it('чужий контакт (інший user_id або без нього) відхиляється; свій після цього приймається', async () => {
    const user = await createUser();
    const chatId = await start(user);

    expect((await contact(chatId, '+380672223344', chatId + 999)).result).toBe('FOREIGN_CONTACT');
    const noUserId = await webhook(chatId, { contact: { phone_number: '+380672223344' } });
    expect(noUserId.result).toBe('FOREIGN_CONTACT');
    expect(await dbPhone(user)).toMatchObject({ phone_enc: null, phone_verified: false, can_execute: false });

    expect((await contact(chatId, '+380672223344')).result).toBe('VERIFIED');
  });

  it('без попереднього /start і з нерозпізнаним номером нічого не змінюється', async () => {
    expect((await contact(newChat(), '+380673334455')).result).toBe('NO_PENDING_VERIFICATION');

    const user = await createUser();
    const chatId = await start(user);
    expect((await contact(chatId, '0673334455')).result).toBe('INVALID_PHONE');
    expect(await dbPhone(user)).toMatchObject({ phone_verified: false });
  });

  it('номер зайнятий іншим акаунтом (23505): БД без змін, ключ чату видалено', async () => {
    const owner = await createUser();
    expect((await contact(await start(owner), '+380674445566')).result).toBe('VERIFIED');

    const other = await createUser({ phone: '+380500000000' });
    const before = await dbPhone(other);
    const chatId = await start(other);

    expect(await contact(chatId, '+380674445566')).toEqual({ statusCode: 200, result: 'PHONE_ALREADY_USED' });
    expect(await dbPhone(other)).toEqual(before);
    expect(await redis.exists(`tg_chat:${chatId}`)).toBe(0);
    expect(sentTo(chatId).at(-1)!.text).toContain('іншого акаунта');
  });

  it('збій БД → 500, ключ чату лишається для повтору від Telegram', async () => {
    const user = await createUser();
    const chatId = await start(user);
    const spy = vi.spyOn(usersService, 'markPhoneVerified').mockRejectedValueOnce(new Error('db down'));

    expect((await contact(chatId, '+380675556677')).statusCode).toBe(500);
    expect(await redis.get(`tg_chat:${chatId}`)).toBe(user.guid);
    expect((await contact(chatId, '+380675556677')).result).toBe('VERIFIED');
    spy.mockRestore();
  });

  it('акаунт видалено між /start і contact → PII не відновлюється', async () => {
    const user = await createUser();
    const chatId = await start(user);
    await app.inject({ method: 'DELETE', url: '/api/v1/me', headers: user.headers });

    expect((await contact(chatId, '+380676667788')).result).toBe('ACCOUNT_UNAVAILABLE');
    const profiles = await pool.query('SELECT 1 FROM pii_profiles WHERE user_guid = $1', [user.guid]);
    expect(profiles.rowCount).toBe(0);
  });
});

describe('long polling', () => {
  it('/start і contact із getUpdates проходять той самий обробник і підтверджують номер', async () => {
    const user = await createUser();
    const { token } = (await link(user)).json();
    const chatId = newChat();
    const message = { chat: { id: chatId, type: 'private' }, from: { id: chatId } };
    const batches = [
      [{ update_id: 1, message: { ...message, text: `/start ${token}` } }],
      [{ update_id: 2, message: { ...message, contact: { phone_number: '380677778899', user_id: chatId } } }],
    ];
    const worker = new TelegramPollingWorker({
      getUpdates: (_offset, signal) => {
        const next = batches.shift();
        if (next) return Promise.resolve(next);
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
      },
    });

    worker.start();
    try {
      await vi.waitFor(async () => expect(await dbPhone(user)).toMatchObject({ phone_verified: true, can_execute: true }));
    } finally {
      await worker.stop();
    }
    expect(decryptFromBuffer((await dbPhone(user)).phone_enc)).toBe('+380677778899');
  });
});
