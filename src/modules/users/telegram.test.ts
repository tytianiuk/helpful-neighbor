/** Unit: нормалізація номера, клієнти Bot API, секрет вебхука, перевірки конфігурації. */
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { handleUpdate } = vi.hoisted(() => ({ handleUpdate: vi.fn() }));

vi.mock('./phone-verification.service.js', () => ({ phoneVerificationService: { handleUpdate } }));

import { envSchema } from '../../config/env.js';
import { registerErrorHandler } from '../../shared/errors/app-error.js';
import { maskPhone, normalizePhone } from './phone.js';
import { createTelegramBotClient, HttpTelegramBotClient, MockTelegramBotClient } from './telegram-bot.client.js';
import { telegramRoutes, type TelegramRoutesOptions } from './telegram.routes.js';

const SECRET = 'webhook_secret_0123456789';

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('normalizePhone / maskPhone', () => {
  it.each([
    ['+380671234567', '+380671234567'],
    ['380671234567', '+380671234567'],
    ['+38 (067) 123-45-67', '+380671234567'],
  ])('%s → %s', (raw, expected) => {
    expect(normalizePhone(raw)).toBe(expected);
  });

  it.each(['', '0671234567', '+38067', 'abc', '+3806712345678901'])('«%s» → null', (raw) => {
    expect(normalizePhone(raw)).toBeNull();
  });

  it('маскує середину номера', () => {
    expect(maskPhone('+380671234567')).toBe('+380*******67');
  });
});

describe('TelegramBotClient', () => {
  it('mock: успіх без жодного мережевого виклику', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const client = createTelegramBotClient('mock', '');

    await expect(client.sendMessage(1, 'привіт')).resolves.toBeUndefined();

    expect(client).toBeInstanceOf(MockTelegramBotClient);
    expect((client as MockTelegramBotClient).sent).toEqual([{ chatId: 1, text: 'привіт' }]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('webhook: POST sendMessage з chat_id, text і reply_markup', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ status: 200 });
    await new HttpTelegramBotClient('123:abc', fetchFn).sendMessage(42, 'текст', { remove_keyboard: true });

    expect(createTelegramBotClient('webhook', '123:abc')).toBeInstanceOf(HttpTelegramBotClient);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://api.telegram.org/bot123:abc/sendMessage');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ chat_id: 42, text: 'текст', reply_markup: { remove_keyboard: true } });
  });

  it.each([
    ['HTTP 403', vi.fn().mockResolvedValue({ status: 403 })],
    ['мережевий збій', vi.fn().mockRejectedValue(new Error('request to https://api.telegram.org/bot123:abc failed'))],
  ])('%s → помилка без токена бота в тексті', async (_name, fetchFn) => {
    const error = await new HttpTelegramBotClient('123:abc', fetchFn).sendMessage(42, 'x').catch((e: Error) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain('123:abc');
  });
});

describe('POST /webhooks/telegram: секрет і формат відповіді', () => {
  const update = { message: { chat: { id: 7, type: 'private' }, from: { id: 7 }, text: '/start abc' } };

  async function call(options: TelegramRoutesOptions, headers: Record<string, string> = {}, payload: object = update) {
    const app = Fastify();
    registerErrorHandler(app);
    await app.register(telegramRoutes, options);
    return app.inject({ method: 'POST', url: '/webhooks/telegram', headers, payload });
  }

  it.each([
    ['без заголовка', {}],
    ['з неправильним секретом', { 'x-telegram-bot-api-secret-token': 'wrong' }],
  ])('%s → 401, оновлення не обробляється', async (_name, headers) => {
    const res = await call({ secret: SECRET, mode: 'webhook' }, headers as Record<string, string>);

    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHORIZED');
    expect(handleUpdate).not.toHaveBeenCalled();
  });

  it('правильний секрет → 200; у режимі webhook результат не розкривається', async () => {
    handleUpdate.mockResolvedValue('CONTACT_REQUESTED');
    const res = await call({ secret: SECRET, mode: 'webhook' }, { 'x-telegram-bot-api-secret-token': SECRET });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(handleUpdate).toHaveBeenCalledWith(update);
  });

  it('непідтримуване оновлення → 200 IGNORED', async () => {
    const res = await call({ secret: '', mode: 'mock' }, {}, { edited_message: {} });

    expect(res.json()).toEqual({ ok: true, result: 'IGNORED' });
    expect(handleUpdate).not.toHaveBeenCalled();
  });
});

describe('Конфігурація Telegram', () => {
  const parse = (patch: Record<string, string>) => envSchema.safeParse({ ...process.env, ...patch });
  const failedPaths = (patch: Record<string, string>) => parse(patch).error?.issues.map((i) => i.path.join('.'));

  it('mock поза production не потребує токена та секрету', () => {
    expect(parse({}).success).toBe(true);
  });

  it('webhook вимагає токен і секрет', () => {
    expect(failedPaths({ TELEGRAM_BOT_MODE: 'webhook' })).toEqual(['TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET']);
    expect(
      parse({ TELEGRAM_BOT_MODE: 'webhook', TELEGRAM_BOT_TOKEN: '1:a', TELEGRAM_WEBHOOK_SECRET: SECRET }).success,
    ).toBe(true);
  });

  it('production вимагає секрет навіть у mock', () => {
    expect(failedPaths({ NODE_ENV: 'production' })).toEqual(['TELEGRAM_WEBHOOK_SECRET']);
    expect(parse({ NODE_ENV: 'production', TELEGRAM_WEBHOOK_SECRET: SECRET }).success).toBe(true);
  });
});
