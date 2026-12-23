import { env, type Env } from '../../config/env.js';

export type TelegramReplyMarkup =
  | {
      keyboard: { text: string; request_contact?: boolean }[][];
      resize_keyboard?: boolean;
      one_time_keyboard?: boolean;
    }
  | { remove_keyboard: true };

/** Лише та частина Bot API, яка потрібна для підтвердження телефону. */
export interface TelegramBotClient {
  sendMessage(chatId: number, text: string, replyMarkup?: TelegramReplyMarkup): Promise<void>;
}

export interface SentMessage {
  chatId: number;
  text: string;
  replyMarkup?: TelegramReplyMarkup;
}

const MOCK_HISTORY_LIMIT = 100;
const SEND_TIMEOUT_MS = 5_000;
/** Тривалість long polling на боці Telegram. */
const POLL_TIMEOUT_SECONDS = 25;
/** Із запасом понад POLL_TIMEOUT_SECONDS: обрив мережі не має вішати цикл назавжди. */
const POLL_REQUEST_TIMEOUT_MS = 35_000;

/** Update від getUpdates: update_id потрібен для offset, решту перевіряє telegram-update.ts. */
export interface RawTelegramUpdate {
  update_id: number;
  message?: unknown;
}

export interface TelegramUpdatesSource {
  getUpdates(offset: number, signal: AbortSignal): Promise<RawTelegramUpdate[]>;
}

export class TelegramHttpError extends Error {
  constructor(
    method: string,
    readonly status: number,
  ) {
    super(`Telegram ${method}: HTTP ${status}`);
  }
}

/** Заглушка: без мережевих викликів; останні повідомлення лишаються в пам'яті для перевірок. */
export class MockTelegramBotClient implements TelegramBotClient {
  readonly sent: SentMessage[] = [];

  async sendMessage(chatId: number, text: string, replyMarkup?: TelegramReplyMarkup): Promise<void> {
    this.sent.push({ chatId, text, ...(replyMarkup ? { replyMarkup } : {}) });
    if (this.sent.length > MOCK_HISTORY_LIMIT) this.sent.shift();
  }
}

export class HttpTelegramBotClient implements TelegramBotClient, TelegramUpdatesSource {
  constructor(
    private readonly token: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async sendMessage(chatId: number, text: string, replyMarkup?: TelegramReplyMarkup): Promise<void> {
    await this.call(
      'sendMessage',
      { chat_id: chatId, text, reply_markup: replyMarkup },
      AbortSignal.timeout(SEND_TIMEOUT_MS),
    );
  }

  /** Long polling; offset підтверджує всі оновлення з меншим update_id. */
  async getUpdates(offset: number, signal: AbortSignal): Promise<RawTelegramUpdate[]> {
    const response = await this.call(
      'getUpdates',
      { offset, timeout: POLL_TIMEOUT_SECONDS, allowed_updates: ['message'] },
      AbortSignal.any([signal, AbortSignal.timeout(POLL_REQUEST_TIMEOUT_MS)]),
    );
    const body = (await response.json().catch(() => null)) as { ok?: boolean; result?: unknown } | null;
    if (!body?.ok || !Array.isArray(body.result)) {
      throw new Error('Telegram getUpdates: некоректна відповідь');
    }
    return body.result as RawTelegramUpdate[];
  }

  /** Помилки навмисно без причини, URL і тіла: там токен бота та chat_id. */
  private async call(method: string, payload: object, signal: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchFn(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });
    } catch {
      throw new Error(`Telegram ${method}: мережева помилка або тайм-аут`);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new TelegramHttpError(method, response.status);
    }
    return response;
  }
}

export function createTelegramBotClient(
  mode: Env['TELEGRAM_BOT_MODE'] = env.TELEGRAM_BOT_MODE,
  token: string = env.TELEGRAM_BOT_TOKEN,
): TelegramBotClient {
  return mode === 'mock' ? new MockTelegramBotClient() : new HttpTelegramBotClient(token);
}

export const telegramBotClient = createTelegramBotClient();
