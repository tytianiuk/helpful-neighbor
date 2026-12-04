import { AppError } from '../../shared/errors/app-error.js';
import { ReportsRepository, reportsRepository } from '../../shared/s3/reports.repository.js';
import { UsersRepository, usersRepository } from '../users/users.repository.js';
import { DisputesRepository, disputesRepository, type DisputeDetailsRow } from './disputes.repository.js';

/** Читання спорів. Відкриття та вердикт — переходи FSM, тому живуть в OrdersService. */
export class DisputesService {
  constructor(
    private readonly disputes: DisputesRepository = disputesRepository,
    private readonly users: UsersRepository = usersRepository,
    private readonly reports: ReportsRepository = reportsRepository,
  ) {}

  /** Учасники замовлення або модератор. Адреса й телефон не повертаються. */
  async getById(userGuid: string, disputeId: string) {
    const user = await this.requireActiveUser(userGuid);
    const row = await this.disputes.findById(disputeId);
    if (!row) throw new AppError('NOT_FOUND', 'Спір не знайдено');
    if (!user.is_moderator && row.customer_guid !== userGuid && row.executor_guid !== userGuid) {
      throw new AppError('FORBIDDEN', 'Недостатньо прав для цієї дії');
    }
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
    };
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
