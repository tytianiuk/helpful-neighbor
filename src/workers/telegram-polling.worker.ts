import { setTimeout as sleep } from 'node:timers/promises';
import { env } from '../config/env.js';
import {
  HttpTelegramBotClient,
  TelegramHttpError,
  type RawTelegramUpdate,
  type TelegramUpdatesSource,
} from '../modules/users/telegram-bot.client.js';
import { handleRawUpdate } from '../modules/users/telegram-update.js';

/** Скільки разів пробувати оновлення, перш ніж пропустити його й не блокувати чергу. */
const MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/**
 * Long polling Telegram для TELEGRAM_BOT_MODE=polling (ADR_009). offset лише в пам'яті.
 * Токен, chat_id і номер телефону не логуються.
 */
export class TelegramPollingWorker {
  private loop: Promise<void> | undefined;
  private abort = new AbortController();
  private offset = 0;
  private failedAttempts = 0;

  constructor(
    private readonly source: TelegramUpdatesSource = new HttpTelegramBotClient(env.TELEGRAM_BOT_TOKEN),
    private readonly handle: (update: RawTelegramUpdate) => Promise<unknown> = handleRawUpdate,
    private readonly retryBaseMs: number = RETRY_BASE_MS,
  ) {}

  start(): void {
    if (this.loop) return;
    this.abort = new AbortController();
    this.loop = this.run(this.abort.signal);
  }

  /** Перериває long poll і дочікується поточного обробника. */
  async stop(): Promise<void> {
    if (!this.loop) return;
    this.abort.abort();
    await this.loop;
    this.loop = undefined;
  }

  private async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        await this.pollOnce(signal);
        failures = 0;
      } catch (err) {
        if (signal.aborted) break;
        failures += 1;
        this.report(err);
        const delay = Math.min(this.retryBaseMs * 2 ** (failures - 1), RETRY_MAX_MS);
        await sleep(delay, undefined, { signal }).catch(() => undefined);
      }
    }
  }

  private async pollOnce(signal: AbortSignal): Promise<void> {
    for (const update of await this.source.getUpdates(this.offset, signal)) {
      // Необроблене лишається непідтвердженим і прийде після перезапуску
      if (signal.aborted) return;
      try {
        await this.handle(update);
      } catch (err) {
        this.failedAttempts += 1;
        // offset не зсувається: Telegram віддасть це оновлення ще раз
        if (this.failedAttempts < MAX_ATTEMPTS) throw err;
        console.error(`TelegramPollingWorker: оновлення ${update.update_id} пропущено після ${MAX_ATTEMPTS} спроб`);
      }
      this.failedAttempts = 0;
      this.offset = update.update_id + 1;
    }
  }

  private report(err: unknown): void {
    const hint =
      err instanceof TelegramHttpError && err.status === 409
        ? ' — у бота зареєстровано вебхук (викличте deleteWebhook) або запущено другий процес опитування'
        : '';
    console.error(`TelegramPollingWorker: ${(err as Error).message}${hint}`);
  }
}
