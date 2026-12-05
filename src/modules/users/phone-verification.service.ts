import { randomBytes } from 'node:crypto';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors/app-error.js';
import { ConnectionHub, connectionHub } from '../realtime/connection-hub.js';
import {
  LINK_RATE_LIMIT,
  PhoneVerificationRepository,
  phoneVerificationRepository,
  VERIFICATION_TTL_SECONDS,
} from './phone-verification.repository.js';
import { maskPhone, normalizePhone } from './phone.js';
import { telegramBotClient, type TelegramBotClient, type TelegramReplyMarkup } from './telegram-bot.client.js';
import { UsersRepository, usersRepository } from './users.repository.js';
import { UsersService, usersService } from './users.service.js';

export interface TelegramUpdate {
  message: {
    chat: { id: number; type: string };
    from: { id: number };
    text?: string | undefined;
    contact?: { phone_number: string; user_id?: number | undefined } | undefined;
  };
}

export type WebhookResult =
  | 'CONTACT_REQUESTED'
  | 'INVALID_TOKEN'
  | 'VERIFIED'
  | 'FOREIGN_CONTACT'
  | 'NO_PENDING_VERIFICATION'
  | 'INVALID_PHONE'
  | 'PHONE_ALREADY_USED'
  | 'ACCOUNT_UNAVAILABLE'
  | 'IGNORED';

const START_RE = /^\/start(?:@\w+)?(?:\s+(\S+))?\s*$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REMOVE_KEYBOARD: TelegramReplyMarkup = { remove_keyboard: true };
const CONTACT_KEYBOARD: TelegramReplyMarkup = {
  keyboard: [[{ text: 'Поділитися номером телефону', request_contact: true }]],
  resize_keyboard: true,
  one_time_keyboard: true,
};

/** Підтвердження телефону виключно через Telegram-бот (ADR_009). Номер і chat_id не логуються. */
export class PhoneVerificationService {
  constructor(
    private readonly keys: PhoneVerificationRepository = phoneVerificationRepository,
    private readonly users: UsersRepository = usersRepository,
    private readonly profiles: UsersService = usersService,
    private readonly bot: TelegramBotClient = telegramBotClient,
    private readonly hub: ConnectionHub = connectionHub,
  ) {}

  async createLink(userGuid: string) {
    const user = await this.users.findUserById(userGuid);
    if (!user || user.is_anonymized) {
      throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
    }
    const { count, retryAfter } = await this.keys.hitLinkRate(userGuid);
    if (count > LINK_RATE_LIMIT) {
      throw new AppError('RATE_LIMITED', 'Забагато запитів на підтвердження, спробуйте пізніше', {
        retry_after: retryAfter,
      });
    }
    const token = randomBytes(24).toString('base64url');
    await this.keys.saveToken(token, userGuid);
    return {
      bot_url: `https://t.me/${env.TELEGRAM_BOT_USERNAME}?start=${token}`,
      token,
      expires_in: VERIFICATION_TTL_SECONDS,
      mock: env.TELEGRAM_BOT_MODE === 'mock',
    };
  }

  async handleUpdate({ message }: TelegramUpdate): Promise<WebhookResult> {
    // Кнопка request_contact працює лише в приватному чаті з ботом
    if (message.chat.type !== 'private') return 'IGNORED';
    if (message.contact) return this.handleContact(message.chat.id, message.from.id, message.contact);

    const start = START_RE.exec(message.text ?? '');
    return start ? this.handleStart(message.chat.id, start[1]) : 'IGNORED';
  }

  private async handleStart(chatId: number, token: string | undefined): Promise<WebhookResult> {
    const userGuid = token && TOKEN_RE.test(token) ? await this.keys.consumeToken(token) : null;
    if (!userGuid) {
      await this.reply(chatId, 'Посилання недійсне або застаріле. Створіть нове в застосунку.');
      return 'INVALID_TOKEN';
    }
    await this.keys.saveChat(chatId, userGuid);
    await this.reply(
      chatId,
      'Вітаємо в «Сусід-помічнику»! Щоб підтвердити номер телефону, натисніть кнопку нижче. ' +
        'Робіть це, лише якщо ви самі щойно запросили підтвердження в застосунку: ' +
        'не відкривайте чужих посилань.',
      CONTACT_KEYBOARD,
    );
    return 'CONTACT_REQUESTED';
  }

  private async handleContact(
    chatId: number,
    senderId: number,
    contact: NonNullable<TelegramUpdate['message']['contact']>,
  ): Promise<WebhookResult> {
    const userGuid = await this.keys.findChat(chatId);
    if (!userGuid) {
      await this.reply(chatId, 'Спочатку відкрийте посилання підтвердження із застосунку.', REMOVE_KEYBOARD);
      return 'NO_PENDING_VERIFICATION';
    }
    // Антиспуфінг: приймається лише власний контакт відправника
    if (contact.user_id !== senderId) {
      await this.reply(chatId, 'Це чужий контакт. Надішліть свій номер кнопкою нижче.', CONTACT_KEYBOARD);
      return 'FOREIGN_CONTACT';
    }
    const phone = normalizePhone(contact.phone_number);
    if (!phone) {
      await this.reply(chatId, 'Не вдалося розпізнати номер телефону.', CONTACT_KEYBOARD);
      return 'INVALID_PHONE';
    }

    try {
      await this.profiles.markPhoneVerified(userGuid, phone);
    } catch (err) {
      // Інші помилки (збій БД) йдуть у 500: ключ чату лишається, і Telegram повторить оновлення
      if (!(err instanceof AppError)) throw err;
      const taken = err.code === 'PHONE_ALREADY_USED';
      if (!taken && err.code !== 'UNAUTHORIZED' && err.code !== 'NOT_FOUND') throw err;
      await this.keys.deleteChat(chatId);
      await this.reply(
        chatId,
        taken ? "Цей номер уже прив'язаний до іншого акаунта." : 'Акаунт недоступний.',
        REMOVE_KEYBOARD,
      );
      return taken ? 'PHONE_ALREADY_USED' : 'ACCOUNT_UNAVAILABLE';
    }

    await this.keys.deleteChat(chatId);
    this.hub.sendTo([userGuid], {
      type: 'PHONE_VERIFIED',
      payload: { phone: maskPhone(phone), phone_verified: true, can_execute: true },
    });
    await this.reply(chatId, 'Номер телефону успішно підтверджено! Поверніться в застосунок.', REMOVE_KEYBOARD);
    return 'VERIFIED';
  }

  /** Стан уже зафіксовано, тому збій Telegram не ламає вебхук. */
  private async reply(chatId: number, text: string, replyMarkup?: TelegramReplyMarkup): Promise<void> {
    try {
      await this.bot.sendMessage(chatId, text, replyMarkup);
    } catch (err) {
      console.error('Telegram: не вдалося надіслати повідомлення:', (err as Error).message);
    }
  }
}

export const phoneVerificationService = new PhoneVerificationService();
