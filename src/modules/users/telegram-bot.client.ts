import { env } from '../../config/env.js';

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

/** Заглушка: без мережевих викликів; останні повідомлення лишаються в пам'яті для перевірок. */
export class MockTelegramBotClient implements TelegramBotClient {
  readonly sent: SentMessage[] = [];

  async sendMessage(chatId: number, text: string, replyMarkup?: TelegramReplyMarkup): Promise<void> {
    this.sent.push({ chatId, text, ...(replyMarkup ? { replyMarkup } : {}) });
    if (this.sent.length > MOCK_HISTORY_LIMIT) this.sent.shift();
  }
}

export class HttpTelegramBotClient implements TelegramBotClient {
  constructor(
    private readonly token: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  /** Помилки навмисно без причини, URL і тіла: там токен бота та chat_id. */
  async sendMessage(chatId: number, text: string, replyMarkup?: TelegramReplyMarkup): Promise<void> {
    let status: number;
    try {
      const response = await this.fetchFn(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, reply_markup: replyMarkup }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      status = response.status;
    } catch {
      throw new Error('Telegram sendMessage: мережева помилка або тайм-аут');
    }
    if (status < 200 || status >= 300) {
      throw new Error(`Telegram sendMessage: HTTP ${status}`);
    }
  }
}

export function createTelegramBotClient(
  mode: 'mock' | 'webhook' = env.TELEGRAM_BOT_MODE,
  token: string = env.TELEGRAM_BOT_TOKEN,
): TelegramBotClient {
  return mode === 'webhook' ? new HttpTelegramBotClient(token) : new MockTelegramBotClient();
}

export const telegramBotClient = createTelegramBotClient();
