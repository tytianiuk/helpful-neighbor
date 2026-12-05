import { decryptFromBuffer } from '../../shared/crypto/pii.js';
import { withTransaction } from '../../shared/database/pool.js';
import { AppError } from '../../shared/errors/app-error.js';
import { ReportsRepository, reportsRepository } from '../../shared/s3/reports.repository.js';
import { OrdersRepository, ordersRepository } from '../orders/orders.repository.js';
import { UsersRepository, usersRepository } from '../users/users.repository.js';
import { DisputesRepository, disputesRepository, type DisputeDetailsRow } from './disputes.repository.js';

/** Лише ці ключі metadata виходять в API: нове поле аудиту не потрапить у відповідь саме по собі. */
const HISTORY_METADATA_KEYS = ['from', 'to', 'dispute_id', 'resolution'];

/** Читання спорів. Відкриття та вердикт — переходи FSM, тому живуть в OrdersService. */
export class DisputesService {
  constructor(
    private readonly disputes: DisputesRepository = disputesRepository,
    private readonly users: UsersRepository = usersRepository,
    private readonly reports: ReportsRepository = reportsRepository,
    private readonly orders: OrdersRepository = ordersRepository,
  ) {}

  /**
   * Учасники замовлення або модератор. Модератор отримує status_history; контакти (participant_contacts) —
   * лише модератор, який не є учасником, і лише поки замовлення в DISPUTED (FR-6.3, ADR_007).
   */
  async getById(userGuid: string, disputeId: string) {
    const user = await this.requireActiveUser(userGuid);
    const row = await this.disputes.findById(disputeId);
    if (!row) throw new AppError('NOT_FOUND', 'Спір не знайдено');
    const isParticipant = row.customer_guid === userGuid || row.executor_guid === userGuid;
    if (!user.is_moderator && !isParticipant) {
      throw new AppError('FORBIDDEN', 'Недостатньо прав для цієї дії');
    }
    const contacts =
      user.is_moderator && !isParticipant && row.order_status === 'DISPUTED'
        ? await this.revealContacts(userGuid, row)
        : null;
    return {
      dispute_id: row.id,
      order_id: row.order_id,
      order_status: row.order_status,
      opened_by_guid: row.opened_by_guid,
      moderator_guid: row.moderator_guid,
      reason: row.reason,
      resolution: row.resolution,
      created_at: row.created_at.toISOString(),
      resolved_at: row.resolved_at?.toISOString() ?? null,
      photo_url: await this.photoUrl(row),
      ...(contacts ? { participant_contacts: contacts } : {}),
      ...(user.is_moderator ? { status_history: await this.statusHistory(row.order_id) } : {}),
    };
  }

  private async statusHistory(orderId: string) {
    const rows = await this.orders.listStatusHistory(orderId);
    return rows.map(({ action, created_at, metadata }) => ({
      action,
      created_at: created_at.toISOString(),
      metadata: Object.fromEntries(Object.entries(metadata).filter(([key]) => HISTORY_METADATA_KEYS.includes(key))),
    }));
  }

  /**
   * Розшифрування й запис аудиту — одна транзакція: без запису контакти не віддаються,
   * а блокування замовлення не дає паралельному вердикту проскочити повз перевірку статусу.
   */
  private revealContacts(moderatorGuid: string, row: DisputeDetailsRow) {
    return withTransaction(async (client) => {
      const order = await this.orders.findById(row.order_id, client, true);
      if (order?.status !== 'DISPUTED') return null;

      const contact = async (guid: string | null) => {
        const profile = guid ? await this.users.findPiiProfile(guid, client) : null;
        return {
          full_name: profile ? decryptFromBuffer(profile.full_name_enc) : null,
          phone: profile?.phone_enc ? decryptFromBuffer(profile.phone_enc) : null,
        };
      };
      const addressEnc = await this.orders.findExactAddressEnc(order.id, client);
      const contacts = {
        customer: await contact(order.customer_guid),
        executor: await contact(order.executor_guid),
        exact_address: addressEnc ? decryptFromBuffer(addressEnc) : null,
      };
      await this.orders.insertAudit(
        order.id,
        moderatorGuid,
        'DISPUTE_CONTACTS_VIEWED',
        { dispute_id: row.id },
        client,
      );
      return contacts;
    });
  }

  /** Відкриті спори для модератора (права перевіряються за БД). */
  async listOpen(userGuid: string) {
    const user = await this.requireActiveUser(userGuid);
    if (!user.is_moderator) throw new AppError('FORBIDDEN', 'Недостатньо прав для цієї дії');

    const rows = await this.disputes.listOpen();
    const items = await Promise.all(
      rows.map(async (row) => ({
        dispute_id: row.id,
        order_id: row.order_id,
        customer_guid: row.customer_guid,
        executor_guid: row.executor_guid,
        category: row.category,
        description: row.description,
        reward_amount: row.reward_amount,
        reason: row.reason,
        created_at: row.created_at.toISOString(),
        photo_url: await this.photoUrl(row),
      })),
    );
    return { items };
  }

  private async photoUrl(row: DisputeDetailsRow): Promise<string | null> {
    if (!row.photo_s3_key) return null;
    // Поки спір відкритий, оригінал у reports/ може зникнути за lifecycle — віддаємо копію.
    const key = row.resolved_at ? row.photo_s3_key : this.reports.evidenceKey(row.photo_s3_key);
    return this.reports.presignGet(key);
  }

  private async requireActiveUser(userGuid: string) {
    const user = await this.users.findUserById(userGuid);
    if (!user || user.is_anonymized) throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
    return user;
  }
}

export const disputesService = new DisputesService();
