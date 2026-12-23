import { decryptFromBuffer } from '../../shared/crypto/pii.js';
import { withTransaction } from '../../shared/database/pool.js';
import { AppError } from '../../shared/errors/app-error.js';
import { DisputesRepository, disputesRepository } from '../disputes/disputes.repository.js';
import { OrdersRepository, ordersRepository, type OrderRow } from '../orders/orders.repository.js';
import { SagaStepsRepository, sagaStepsRepository, type SagaStepHistoryRow } from '../payments/saga-steps.repository.js';
import { RateLimitRepository, rateLimitRepository } from './rate-limit.repository.js';
import { UsersRepository, usersRepository } from './users.repository.js';

const decryptOptional = (value: Buffer | null | undefined): string | null => (value ? decryptFromBuffer(value) : null);

const toStep = ({ step_type, status, amount, created_at }: SagaStepHistoryRow) => ({
  step_type,
  status,
  amount,
  created_at: created_at.toISOString(),
});

/** Поля, спільні для обох ролей. GUID другої сторони свідомо не входить. */
const toOrder = (order: OrderRow) => ({
  id: order.id,
  category: order.category,
  reward_amount: order.reward_amount,
  status: order.status,
  created_at: order.created_at.toISOString(),
  closed_at: order.closed_at?.toISOString() ?? null,
});

/** Експорт власних персональних даних (GDPR, ADR_007, nfr.md §9). */
export class DataExportService {
  constructor(
    private readonly users: UsersRepository = usersRepository,
    private readonly orders: OrdersRepository = ordersRepository,
    private readonly steps: SagaStepsRepository = sagaStepsRepository,
    private readonly limits: RateLimitRepository = rateLimitRepository,
    private readonly disputes: DisputesRepository = disputesRepository,
  ) {}

  async exportData(userGuid: string) {
    const active = await this.users.findUserById(userGuid);
    if (!active || active.is_anonymized) {
      throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
    }
    await this.limits.consumeDataExport(userGuid);

    return withTransaction(async (client) => {
      // Блокування рядка не дає паралельному DELETE /me прибрати профіль посеред експорту
      const user = await this.users.findUserById(userGuid, client, true);
      if (!user || user.is_anonymized) {
        throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
      }
      const profile = await this.users.findPiiProfile(userGuid, client);
      if (!profile) {
        throw new AppError('NOT_FOUND', 'Профіль не знайдено');
      }

      const orders = await this.orders.listAllByParticipant(userGuid, client);
      const asCustomer = orders.filter((order) => order.customer_guid === userGuid);
      const asExecutor = orders.filter((order) => order.executor_guid === userGuid);
      // Адреса належить замовнику: для замовлень виконавця вона навіть не читається
      const addresses = await this.orders.findExactAddressesEnc(
        asCustomer.map((order) => order.id),
        client,
      );
      const steps = await this.steps.listByOrderIds(
        orders.map((order) => order.id),
        client,
      );
      const stepsOf = (orderId: string) => steps.filter((step) => step.order_id === orderId);

      const disputes = await this.disputes.listByParticipant(userGuid, client);

      await this.orders.insertAudit(null, userGuid, 'PERSONAL_DATA_EXPORTED', {}, client);

      return {
        exported_at: new Date().toISOString(),
        profile: {
          user_guid: user.user_guid,
          full_name: decryptFromBuffer(profile.full_name_enc),
          phone: decryptOptional(profile.phone_enc),
          phone_verified: profile.phone_verified,
          home_address: decryptOptional(profile.home_address_enc),
          can_execute: user.can_execute,
          is_moderator: user.is_moderator,
          registered_at: user.created_at.toISOString(),
        },
        orders_as_customer: asCustomer.map((order) => ({
          ...toOrder(order),
          description: order.description,
          approx_lat: order.approx_lat,
          approx_lng: order.approx_lng,
          exact_address: decryptOptional(addresses.get(order.id)),
          payment_steps: stepsOf(order.id).map(toStep),
        })),
        // Без опису (вільний текст замовника), координат та адреси; з платежів — лише власна виплата
        orders_as_executor: asExecutor.map((order) => ({
          ...toOrder(order),
          payment_steps: stepsOf(order.id)
            .filter((step) => step.step_type === 'PAYOUT')
            .map(toStep),
        })),
        disputes: disputes.map((dispute) => ({
          dispute_id: dispute.id,
          order_id: dispute.order_id,
          // Причина — вільний текст автора: іншій стороні спору в експорт не віддається
          reason: dispute.opened_by_guid === userGuid ? dispute.reason : null,
          resolution: dispute.resolution,
          created_at: dispute.created_at.toISOString(),
          resolved_at: dispute.resolved_at?.toISOString() ?? null,
        })),
      };
    });
  }
}

export const dataExportService = new DataExportService();
