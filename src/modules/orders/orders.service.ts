import type { PoolClient } from 'pg';
import { decryptFromBuffer, encryptToBuffer } from '../../shared/crypto/pii.js';
import {
  hashRequest,
  IdempotencyRepository,
  idempotencyRepository,
  type IdempotencyRecord,
  type IdempotencyScope,
} from '../../shared/database/idempotency.repository.js';
import { withTransaction } from '../../shared/database/pool.js';
import { AppError } from '../../shared/errors/app-error.js';
import {
  MAX_REPORT_BYTES,
  PRESIGNED_TTL_SECONDS,
  REPORT_CONTENT_TYPES,
  ReportsRepository,
  reportsRepository,
  type ReportContentType,
} from '../../shared/s3/reports.repository.js';
import { DisputesRepository, disputesRepository, type DisputeResolution } from '../disputes/disputes.repository.js';
import { env } from '../../config/env.js';
import { PaymentSagaService, paymentSagaService, type Claim } from '../payments/payment-saga.service.js';
import { SagaStepsRepository, sagaStepsRepository, type SagaStepRow } from '../payments/saga-steps.repository.js';
import { OrderEvents, orderEvents, type OrderStatusSnapshot } from '../realtime/order-events.js';
import { UsersRepository, usersRepository } from '../users/users.repository.js';
import { assertTransition, invalidTransition, PRIVATE_ACCESS_STATUSES, type OrderStatus } from './order.fsm.js';
import {
  OrdersRepository,
  ordersRepository,
  type OrderCategory,
  type OrderRow,
  type TransitionGuard,
  type TransitionPatch,
} from './orders.repository.js';

export interface CreateOrderInput {
  category: OrderCategory;
  description: string;
  reward_amount: number;
  exact_address: string;
  approx_lat: number;
  approx_lng: number;
}

export interface CreatedOrderDto {
  id: string;
  status: OrderStatus;
  reward_amount: number;
  search_expires_at: string | null;
  created_at: string;
  /** Лише поки холд чекає на оплату (PENDING_PAYMENT). */
  payment?: PaymentInfoDto;
}

export interface PaymentInfoDto {
  checkout_url: string | null;
  mock: boolean;
}

/** DUPLICATE — подію вебхука вже оброблено. */
export type HoldResolution = 'PROCESSED' | 'DUPLICATE';

export interface PrivateDetailsDto {
  exact_address: string | null;
  customer_phone: string | null;
}

export interface OrderDto {
  id: string;
  customer_guid: string;
  executor_guid: string | null;
  category: OrderCategory;
  description: string;
  reward_amount: number;
  status: OrderStatus;
  /** Округлені до ~100 м. */
  approx_lat: number;
  approx_lng: number;
  photo_url: string | null;
  private_details: PrivateDetailsDto | null;
  confirm_deadline_at: string | null;
  /** Лише замовнику в PENDING_PAYMENT. */
  payment?: PaymentInfoDto;
}

/** GET /orders/:id. */
export interface OrderDetailsDto extends OrderDto {
  /** Відкритий або вирішений спір замовлення. */
  dispute_id: string | null;
}

export interface StatusDto {
  id: string;
  status: OrderStatus;
}

export interface CompletedDto extends StatusDto {
  confirm_deadline_at: string | null;
}

const PG_UNIQUE_VIOLATION = '23505';
const HOLD_FAILED_MESSAGE = 'Платіжний шлюз відхилив блокування коштів';

const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);

/** Округлення до ~100 м: у стрічку не потрапляє точне місце. */
const approx = (coordinate: number): number => Math.round(coordinate * 1000) / 1000;

const paymentInfo = (checkoutUrl: string | null): PaymentInfoDto => ({
  checkout_url: checkoutUrl,
  mock: env.PAYMENT_GATEWAY_MODE === 'mock',
});

const createdDto = (order: OrderRow): CreatedOrderDto => ({
  id: order.id,
  status: order.status,
  reward_amount: order.reward_amount,
  search_expires_at: iso(order.search_expires_at),
  created_at: order.created_at.toISOString(),
});

const notFound = () => new AppError('NOT_FOUND', 'Замовлення не знайдено');
const forbidden = () => new AppError('FORBIDDEN', 'Недостатньо прав для цієї дії');

function toOrderDto(order: OrderRow): OrderDto {
  return {
    id: order.id,
    customer_guid: order.customer_guid,
    executor_guid: order.executor_guid,
    category: order.category,
    description: order.description,
    reward_amount: order.reward_amount,
    status: order.status,
    approx_lat: order.approx_lat,
    approx_lng: order.approx_lng,
    photo_url: null,
    private_details: null,
    confirm_deadline_at: iso(order.confirm_deadline_at),
  };
}

function assertSameRequest(record: IdempotencyRecord, scope: IdempotencyScope): void {
  if (record.operation !== scope.operation || record.request_hash !== scope.requestHash) {
    throw new AppError('VALIDATION_ERROR', 'Idempotency-Key уже використано для іншого запиту');
  }
}

export class OrdersService {
  constructor(
    private readonly orders: OrdersRepository = ordersRepository,
    private readonly users: UsersRepository = usersRepository,
    private readonly idempotency: IdempotencyRepository = idempotencyRepository,
    private readonly steps: SagaStepsRepository = sagaStepsRepository,
    private readonly saga: PaymentSagaService = paymentSagaService,
    private readonly reports: ReportsRepository = reportsRepository,
    private readonly disputes: DisputesRepository = disputesRepository,
    private readonly events: OrderEvents = orderEvents,
  ) {}

  // ─── Створення (PENDING_PAYMENT → HOLD → SEARCHING | CANCELLED) ───

  async create(userGuid: string, key: string, input: CreateOrderInput): Promise<CreatedOrderDto> {
    await this.requireActiveUser(userGuid);
    const scope: IdempotencyScope = {
      userGuid,
      key,
      operation: 'CREATE_ORDER',
      // exact_address свідомо не входить у хеш (PII)
      requestHash: hashRequest([
        input.category,
        input.description,
        input.reward_amount,
        approx(input.approx_lat),
        approx(input.approx_lng),
      ]),
    };

    const started = await this.startOrder(scope, input);
    if ('record' in started) {
      return this.replayCreate(scope, started.record);
    }
    return this.finishHold(scope, started.order, started.hold);
  }

  private async startOrder(
    scope: IdempotencyScope,
    input: CreateOrderInput,
  ): Promise<{ order: OrderRow; hold: SagaStepRow } | { record: IdempotencyRecord }> {
    try {
      return await withTransaction(async (client) => {
        if (!(await this.idempotency.claim(scope, client))) {
          const record = (await this.idempotency.find(scope.userGuid, scope.key, client))!;
          assertSameRequest(record, scope);
          return { record };
        }
        // Після claim: повтор уже створеного замовлення не залежить від телефону, а відмова відкочує ключ
        await this.requireVerifiedPhone(scope.userGuid, client);
        const order = await this.orders.insert(
          {
            customerGuid: scope.userGuid,
            category: input.category,
            description: input.description,
            rewardAmount: input.reward_amount,
            approxLat: approx(input.approx_lat),
            approxLng: approx(input.approx_lng),
            idempotencyKey: scope.key,
          },
          client,
        );
        await this.orders.insertOrderPii(order.id, encryptToBuffer(input.exact_address), client);
        await this.orders.insertAudit(order.id, scope.userGuid, 'ORDER_CREATED', { to: order.status }, client);
        const hold = await this.steps.insertPending(order.id, 'HOLD', order.reward_amount, client);
        await this.idempotency.linkOrder(scope, order.id, client);
        return { order, hold };
      });
    } catch (err) {
      // orders.idempotency_key унікальний глобально: ключ уже зайнятий іншим акаунтом
      if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) {
        throw new AppError('VALIDATION_ERROR', 'Idempotency-Key уже використано');
      }
      throw err;
    }
  }

  private async replayCreate(scope: IdempotencyScope, record: IdempotencyRecord): Promise<CreatedOrderDto> {
    if (record.status_code === 402) {
      throw new AppError('PAYMENT_HOLD_FAILED', HOLD_FAILED_MESSAGE, { order_id: record.order_id });
    }
    if (record.status_code !== null) {
      return record.response_body as CreatedOrderDto;
    }
    // Попередній запит обірвався між транзакціями — продовжуємо HOLD з тим самим ключем шлюзу.
    const order = await this.orders.findById(record.order_id!);
    const hold = await this.steps.find(record.order_id!, 'HOLD');
    if (!order || !hold) throw notFound();
    return this.finishHold(scope, order, hold);
  }

  private async finishHold(scope: IdempotencyScope, order: OrderRow, hold: SagaStepRow): Promise<CreatedOrderDto> {
    // Вебхук або тайм-аут уже вирішили долю замовлення — шлюз повторно не викликається
    const outcome = order.status === 'PENDING_PAYMENT' ? await this.saga.hold(hold, order.created_at) : null;

    if (outcome && !outcome.ok) {
      // Замовник бачить лише 402, тож причина (відмова картки чи помилка інтеграції) потрібна в лозі
      console.error(`Payment Saga: ${hold.idempotency_key} відхилено: ${outcome.error}`);
    }

    let changed: OrderRow | undefined;
    const saved = await withTransaction(async (client) => {
      const current = (await this.orders.findById(order.id, client, true))!;
      const record = (await this.idempotency.find(scope.userGuid, scope.key, client))!;
      if (record.status_code !== null) {
        return null; // паралельний повтор уже зберіг відповідь
      }

      let body = createdDto(current);
      if (current.status === 'PENDING_PAYMENT' && outcome) {
        if (outcome.ok && outcome.pending) {
          await this.steps.setGatewayTx(hold.id, outcome.gatewayTxId, client);
          body = { ...body, payment: paymentInfo(outcome.pending.checkoutUrl) };
        } else {
          const to: OrderStatus = outcome.ok ? 'SEARCHING' : 'CANCELLED';
          changed = await this.applyTransition(client, order.id, 'PENDING_PAYMENT', to, null);
          body = createdDto(changed);
          if (outcome.ok) await this.steps.markSucceeded(hold.id, outcome.gatewayTxId, client);
          else await this.steps.markFailed(hold.id, outcome.error, client);
        }
      }
      const statusCode = body.status === 'CANCELLED' ? 402 : 201;
      await this.idempotency.saveResponse(scope, order.id, statusCode, body, client);
      return { statusCode, body };
    });
    if (changed) this.announce(changed);

    if (!saved) {
      return this.replayCreate(scope, (await this.idempotency.find(scope.userGuid, scope.key))!);
    }
    if (saved.statusCode === 402) {
      throw new AppError('PAYMENT_HOLD_FAILED', HOLD_FAILED_MESSAGE, { order_id: order.id });
    }
    return saved.body;
  }

  // ─── Асинхронне підтвердження HOLD (вебхук, тайм-аут оплати; ADR_013) ───

  /** PENDING_PAYMENT → SEARCHING. Холд, що пройшов після скасування, одразу повертається. */
  async confirmHold(orderId: string, gatewayTxId: string, claim?: Claim): Promise<HoldResolution> {
    let changed: OrderRow | undefined;
    let cancelled = false;
    const result = await withTransaction(async (client): Promise<HoldResolution> => {
      const fresh = !claim || (await claim(client));
      const order = await this.lockOrder(orderId, client);
      cancelled = order.status === 'CANCELLED';
      if (!fresh) return 'DUPLICATE';

      const hold = await this.steps.find(orderId, 'HOLD', client);
      if (!hold) return 'PROCESSED';
      if (order.status === 'PENDING_PAYMENT') {
        changed = await this.applyTransition(client, orderId, order.status, 'SEARCHING', null);
        await this.steps.markSucceeded(hold.id, gatewayTxId, client);
      } else if (cancelled && (hold.status === 'PENDING' || hold.status === 'FAILED')) {
        await this.steps.markSucceeded(hold.id, gatewayTxId, client);
        await this.steps.insertPending(orderId, 'REFUND', order.reward_amount, client);
        await this.orders.insertAudit(orderId, null, 'PAYMENT_LATE_HOLD_RELEASED', {}, client);
      }
      return 'PROCESSED';
    });
    if (changed) this.announce(changed);
    // Ідемпотентно, тому й для дубліката: збій після коміту не лишає кошти заблокованими
    if (cancelled) await this.saga.settleRefund(orderId);
    return result;
  }

  /** PENDING_PAYMENT → CANCELLED; в інших станах нічого не змінює. */
  async failHold(orderId: string, reason: string, claim?: Claim): Promise<HoldResolution> {
    let changed: OrderRow | undefined;
    const result = await withTransaction(async (client): Promise<HoldResolution> => {
      if (claim && !(await claim(client))) return 'DUPLICATE';
      const order = await this.lockOrder(orderId, client);
      if (order.status !== 'PENDING_PAYMENT') return 'PROCESSED';
      changed = await this.applyTransition(client, orderId, order.status, 'CANCELLED', null);
      const hold = await this.steps.find(orderId, 'HOLD', client);
      if (hold) await this.steps.markFailed(hold.id, reason, client);
      return 'PROCESSED';
    });
    if (changed) this.announce(changed);
    return result;
  }

  /** Тайм-аут оплати. Спершу стан у шлюзі: оплачений холд підтверджується, а не скасовується. */
  async expirePayment(orderId: string): Promise<boolean> {
    const order = await this.orders.findById(orderId);
    if (order?.status !== 'PENDING_PAYMENT') return false;
    const hold = await this.steps.find(orderId, 'HOLD');
    if (hold?.gateway_tx_id) {
      const state = await this.saga.holdState(hold.gateway_tx_id);
      if (state.state === 'held') {
        await this.confirmHold(orderId, state.gatewayTxId);
        return true;
      }
      if (state.state === 'open') await this.saga.expireHold(hold);
    }
    await this.failHold(orderId, 'Тайм-аут оплати');
    return true;
  }

  private announce(order: OrderRow): void {
    this.events.statusChanged(order);
    // Без await: розсилка поблизу не затримує відповідь API
    if (order.status === 'SEARCHING') void this.events.newNearbyOrder(order);
  }

  // ─── Переходи виконавця ───

  async accept(userGuid: string, key: string, orderId: string): Promise<OrderDto> {
    await this.requireVerifiedExecutor(userGuid);
    const scope = this.scope(userGuid, key, 'ACCEPT_ORDER', [orderId]);

    let taken: OrderRow | undefined; // при повторі з тим самим ключем лишається порожнім
    const body = await this.idempotent(scope, orderId, async (client, changed) => {
      assertTransition('SEARCHING', 'ACCEPTED');
      const order = await this.orders.accept(orderId, userGuid, client);
      if (!order) {
        throw await this.explainAcceptFailure(orderId, userGuid, client);
      }
      await this.audit(client, orderId, userGuid, 'SEARCHING', 'ACCEPTED');
      changed(order);
      taken = order;
      return toOrderDto(order); // без private_details: відповідь зберігається в БД
    });
    if (taken) void this.events.orderTaken(taken);

    // PII читаються заново (і при повторі) з перевіркою поточного стану та виконавця.
    const current = await this.orders.findById(orderId);
    return { ...body, private_details: current ? await this.privateDetails(current, userGuid) : null };
  }

  private async explainAcceptFailure(orderId: string, userGuid: string, client: PoolClient): Promise<AppError> {
    const order = await this.orders.findById(orderId, client);
    if (!order) return notFound();
    if (order.customer_guid === userGuid) {
      return new AppError('FORBIDDEN', 'Не можна прийняти власне доручення');
    }
    if (order.executor_guid && order.executor_guid !== userGuid) {
      return new AppError('ORDER_ALREADY_TAKEN', 'Це доручення вже прийняв інший виконавець');
    }
    return invalidTransition(order.status, 'ACCEPTED');
  }

  async start(userGuid: string, key: string, orderId: string): Promise<StatusDto> {
    await this.requireActiveUser(userGuid);
    return this.idempotent(this.scope(userGuid, key, 'START_ORDER', [orderId]), orderId, async (client, changed) => {
      const order = await this.lockOrder(orderId, client);
      if (order.executor_guid !== userGuid) throw forbidden();
      const guard = { executorGuid: userGuid };
      changed(await this.applyTransition(client, orderId, order.status, 'IN_PROGRESS', userGuid, guard));
      return { id: orderId, status: 'IN_PROGRESS' as const };
    });
  }

  async createUploadUrl(userGuid: string, orderId: string, contentType: ReportContentType) {
    await this.requireActiveUser(userGuid);
    const order = await this.orders.findById(orderId);
    if (!order) throw notFound();
    if (order.executor_guid !== userGuid) throw forbidden();
    if (order.status !== 'IN_PROGRESS') {
      throw invalidTransition(order.status, 'PENDING_CONFIRMATION');
    }
    const s3Key = this.reports.newKey(order.id);
    return {
      upload_url: await this.reports.presignPut(s3Key, contentType),
      s3_key: s3Key,
      expires_in: PRESIGNED_TTL_SECONDS,
    };
  }

  async complete(userGuid: string, key: string, orderId: string, s3Key: string): Promise<CompletedDto> {
    await this.requireActiveUser(userGuid);
    const scope = this.scope(userGuid, key, 'COMPLETE_ORDER', [orderId, s3Key]);

    // Повтор з офлайн-черги не повинен залежати від поточного стану замовлення чи S3.
    const replay = await this.findReplay<CompletedDto>(scope);
    if (replay) return replay;

    try {
      // HeadObject виконується поза транзакцією, щоб не тримати блокування під час мережевого виклику.
      const order = await this.orders.findById(orderId);
      if (!order) throw notFound();
      if (order.executor_guid !== userGuid) throw forbidden();
      assertTransition(order.status, 'PENDING_CONFIRMATION');
      await this.assertReport(orderId, s3Key);
    } catch (err) {
      // Паралельний дублікат міг завершитися, поки тривали перевірки
      const finished = await this.findReplay<CompletedDto>(scope);
      if (finished) return finished;
      throw err;
    }

    return this.idempotent(scope, orderId, async (client, changed) => {
      const updated = await this.applyTransition(
        client,
        orderId,
        'IN_PROGRESS',
        'PENDING_CONFIRMATION',
        userGuid,
        { executorGuid: userGuid },
        { photoS3Key: s3Key },
      );
      changed(updated);
      return { id: orderId, status: updated.status, confirm_deadline_at: iso(updated.confirm_deadline_at) };
    });
  }

  private async assertReport(orderId: string, s3Key: string): Promise<void> {
    const invalid = (reason: string) => new AppError('VALIDATION_ERROR', 'Некоректний фотозвіт', { reason });

    if (!this.reports.isKeyOfOrder(s3Key, orderId)) throw invalid('KEY_MISMATCH');
    const head = await this.reports.head(s3Key);
    if (!head) throw invalid('FILE_NOT_FOUND');
    if (head.size <= 0 || head.size > MAX_REPORT_BYTES) throw invalid('INVALID_SIZE');
    if (!(REPORT_CONTENT_TYPES as readonly string[]).includes(head.contentType ?? '')) {
      throw invalid('INVALID_CONTENT_TYPE');
    }
  }

  // ─── Переходи замовника ───

  async confirm(userGuid: string, key: string, orderId: string): Promise<StatusDto> {
    await this.requireActiveUser(userGuid);
    const scope = this.scope(userGuid, key, 'CONFIRM_ORDER', [orderId]);
    const body = await this.idempotent(scope, orderId, async (client, changed) => {
      const order = await this.lockOrder(orderId, client);
      if (order.customer_guid !== userGuid) throw forbidden();
      // DISPUTED → COMPLETED дозволено лише модератору
      if (order.status !== 'PENDING_CONFIRMATION') throw invalidTransition(order.status, 'COMPLETED');
      changed(await this.applyTransition(client, orderId, order.status, 'COMPLETED', userGuid));
      await this.steps.insertPending(orderId, 'CAPTURE', order.reward_amount, client);
      return { id: orderId, status: 'COMPLETED' as const };
    });
    await this.saga.settleCompletion(orderId);
    return body;
  }

  /** SEARCHING скасовує замовник; ACCEPTED — лише призначений виконавець (відмова). */
  async cancel(userGuid: string, key: string, orderId: string): Promise<StatusDto> {
    await this.requireActiveUser(userGuid);
    const scope = this.scope(userGuid, key, 'CANCEL_ORDER', [orderId]);
    const body = await this.idempotent(scope, orderId, async (client, changed) => {
      const order = await this.lockOrder(orderId, client);
      const isCustomer = order.customer_guid === userGuid;
      const isExecutor = order.executor_guid === userGuid;
      if (!isCustomer && !isExecutor) throw forbidden();
      if (order.status !== 'SEARCHING' && order.status !== 'ACCEPTED') {
        throw invalidTransition(order.status, 'CANCELLED');
      }
      if (order.status === 'SEARCHING' ? !isCustomer : !isExecutor) throw forbidden();

      changed(await this.applyTransition(client, orderId, order.status, 'CANCELLED', userGuid));
      await this.steps.insertPending(orderId, 'REFUND', order.reward_amount, client);
      return { id: orderId, status: 'CANCELLED' as const };
    });
    await this.saga.settleRefund(orderId);
    return body;
  }

  // ─── Системні таймери (src/workers) та арбітраж ───

  /** SearchTimeout: SEARCHING із простроченим search_expires_at → CANCELLED + REFUND. */
  async expireSearch(orderId: string): Promise<boolean> {
    const expired = await withTransaction(async (client) => {
      const order = await this.orders.transition(orderId, 'SEARCHING', 'CANCELLED', client, { searchExpired: true });
      if (!order) return null;
      await this.afterTransition(client, orderId, null, 'SEARCHING', 'CANCELLED');
      await this.steps.insertPending(orderId, 'REFUND', order.reward_amount, client);
      return order;
    });
    if (!expired) return false;
    this.events.statusChanged(expired);
    await this.saga.settleRefund(orderId);
    return true;
  }

  /** AutoConfirm: PENDING_CONFIRMATION після confirm_deadline_at → COMPLETED + CAPTURE → PAYOUT. */
  async autoConfirm(orderId: string): Promise<boolean> {
    const confirmed = await withTransaction(async (client) => {
      const order = await this.orders.transition(orderId, 'PENDING_CONFIRMATION', 'COMPLETED', client, {
        confirmExpired: true,
      });
      if (!order) return null;
      await this.afterTransition(client, orderId, null, 'PENDING_CONFIRMATION', 'COMPLETED');
      await this.steps.insertPending(orderId, 'CAPTURE', order.reward_amount, client);
      return order;
    });
    if (!confirmed) return false;
    this.events.statusChanged(confirmed);
    await this.saga.settleCompletion(orderId);
    return true;
  }

  /** PENDING_CONFIRMATION → DISPUTED у межах 2-годинного вікна; виплата не запускається. */
  async openDispute(userGuid: string, key: string, orderId: string, reason: string) {
    await this.requireActiveUser(userGuid);
    const scope = this.scope(userGuid, key, 'OPEN_DISPUTE', [orderId, reason]);

    // Доказ копіюється до переходу (поза транзакцією): без захищеного фото спір не відкривається.
    const current = await this.orders.findById(orderId);
    if (current?.customer_guid === userGuid && current.status === 'PENDING_CONFIRMATION' && current.photo_s3_key) {
      await this.reports.preserveEvidence(current.photo_s3_key);
    }

    return this.idempotent(
      scope,
      orderId,
      async (client, changed) => {
        const order = await this.lockOrder(orderId, client);
        if (order.customer_guid !== userGuid) throw forbidden();
        changed(await this.applyTransition(client, orderId, order.status, 'DISPUTED', userGuid, { confirmOpen: true }));
        const disputeId = await this.disputes.insert(orderId, userGuid, reason, client);
        return { dispute_id: disputeId, order_id: orderId, status: 'DISPUTED' as const };
      },
      201,
    );
  }

  /** Вердикт модератора. Права перевіряються за БД; власний спір судити не можна. */
  async resolveDispute(moderatorGuid: string, key: string, disputeId: string, resolution: DisputeResolution) {
    const moderator = await this.requireActiveUser(moderatorGuid);
    if (!moderator.is_moderator) throw forbidden();
    const disputeNotFound = () => new AppError('NOT_FOUND', 'Спір не знайдено');
    const dispute = await this.disputes.findById(disputeId);
    if (!dispute) throw disputeNotFound();
    // Конфлікт інтересів: учасник замовлення не може бути арбітром
    if (dispute.customer_guid === moderatorGuid || dispute.executor_guid === moderatorGuid) throw forbidden();

    const orderId = dispute.order_id;
    const to = resolution === 'PAYOUT_EXECUTOR' ? ('COMPLETED' as const) : ('CANCELLED' as const);
    const scope = this.scope(moderatorGuid, key, 'RESOLVE_DISPUTE', [disputeId, resolution]);

    const result = await this.idempotent(scope, orderId, async (client, changed) => {
      const order = await this.lockOrder(orderId, client);
      if (order.status !== 'DISPUTED') throw invalidTransition(order.status, to);
      const meta = { dispute_id: disputeId, resolution };
      changed(await this.applyTransition(client, orderId, order.status, to, moderatorGuid, {}, {}, meta));
      if (!(await this.disputes.resolve(orderId, moderatorGuid, resolution, client))) throw disputeNotFound();
      await this.steps.insertPending(orderId, to === 'COMPLETED' ? 'CAPTURE' : 'REFUND', order.reward_amount, client);
      return { dispute_id: disputeId, order_status: to, resolution };
    });

    if (to === 'COMPLETED') await this.saga.settleCompletion(orderId);
    else await this.saga.settleRefund(orderId);
    await this.releaseEvidence(dispute.photo_s3_key);
    return result;
  }

  /** Вердикт уже зафіксовано, тому збій S3 не ламає відповідь: копія лишається в disputes/. */
  private async releaseEvidence(photoKey: string | null): Promise<void> {
    if (!photoKey) return;
    try {
      await this.reports.releaseEvidence(photoKey);
    } catch (err) {
      console.error(`Не вдалося повернути фото ${photoKey} під lifecycle після спору:`, err);
    }
  }

  // ─── Читання ───

  async getById(userGuid: string, orderId: string): Promise<OrderDetailsDto> {
    await this.requireActiveUser(userGuid);
    const order = await this.orders.findById(orderId);
    if (!order) throw notFound();
    if (order.customer_guid !== userGuid && order.executor_guid !== userGuid) throw forbidden();
    return {
      ...toOrderDto(order),
      photo_url: order.photo_s3_key
        ? await this.reports.presignGet(this.photoKey(order.status, order.photo_s3_key))
        : null,
      private_details: await this.privateDetails(order, userGuid),
      dispute_id: await this.disputes.findIdByOrderId(order.id),
      ...(order.status === 'PENDING_PAYMENT' && order.customer_guid === userGuid
        ? { payment: await this.pendingPayment(order.id) }
        : {}),
    };
  }

  /** Посилання на оплату не зберігається в orders: воно читається з сесії шлюзу. */
  private async pendingPayment(orderId: string): Promise<PaymentInfoDto> {
    const hold = await this.steps.find(orderId, 'HOLD');
    if (!hold?.gateway_tx_id) return paymentInfo(null);
    try {
      const state = await this.saga.holdState(hold.gateway_tx_id);
      return paymentInfo(state.state === 'open' ? state.checkoutUrl : null);
    } catch (err) {
      console.error(`Не вдалося отримати сесію оплати замовлення ${orderId}:`, err);
      return paymentInfo(null);
    }
  }

  async list(userGuid: string, filter: { role?: 'customer' | 'executor'; status?: 'active' | 'history' }) {
    await this.requireActiveUser(userGuid);
    const orders = await this.orders.list(userGuid, filter);
    return { items: orders.map(toOrderDto) };
  }

  async findNearby(userGuid: string, input: { lat: number; lng: number; radius: number }) {
    await this.requireVerifiedExecutor(userGuid);
    const rows = await this.orders.findNearby({
      lat: input.lat,
      lng: input.lng,
      radiusMeters: input.radius,
      excludeCustomerGuid: userGuid,
    });
    return { items: rows.map((row) => ({ ...row, search_expires_at: row.search_expires_at.toISOString() })) };
  }

  /** Під час спору оригінал у reports/ міг уже зникнути, тому віддається копія. */
  private photoKey(status: OrderStatus, key: string): string {
    return status === 'DISPUTED' ? this.reports.evidenceKey(key) : key;
  }

  // ─── Спільні перевірки ───

  /** Єдине місце розшифрування адреси й телефону замовника. */
  private async privateDetails(order: OrderRow, userGuid: string): Promise<PrivateDetailsDto | null> {
    if (order.executor_guid !== userGuid || !PRIVATE_ACCESS_STATUSES.includes(order.status)) {
      return null;
    }
    const addressEnc = await this.orders.findExactAddressEnc(order.id);
    const profile = await this.users.findPiiProfile(order.customer_guid);
    return {
      exact_address: addressEnc ? decryptFromBuffer(addressEnc) : null,
      customer_phone: profile?.phone_enc ? decryptFromBuffer(profile.phone_enc) : null,
    };
  }

  /** Сесія може пережити GDPR-видалення або зміну телефону, тому звіряємось із БД. */
  private async requireActiveUser(userGuid: string) {
    const user = await this.users.findUserById(userGuid);
    if (!user || user.is_anonymized) {
      throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
    }
    return user;
  }

  /** Виконавцю потрібен гарантований канал зв'язку із замовником (ADR_009). */
  private async requireVerifiedPhone(userGuid: string, client: PoolClient): Promise<void> {
    const profile = await this.users.findPiiProfile(userGuid, client);
    if (profile?.phone_verified !== true) {
      throw new AppError('PHONE_NOT_VERIFIED', 'Підтвердіть номер телефону, щоб створити доручення');
    }
  }

  private async requireVerifiedExecutor(userGuid: string): Promise<void> {
    const user = await this.requireActiveUser(userGuid);
    if (!user.can_execute) {
      throw new AppError('EXECUTOR_NOT_VERIFIED', 'Підтвердіть номер телефону, щоб вийти на лінію');
    }
  }

  private async lockOrder(orderId: string, client: PoolClient): Promise<OrderRow> {
    const order = await this.orders.findById(orderId, client, true);
    if (!order) throw notFound();
    return order;
  }

  /** Перехід FSM: перевірка матриці, умовний UPDATE, затирання PII та аудит в одній транзакції. */
  private async applyTransition(
    client: PoolClient,
    orderId: string,
    from: OrderStatus,
    to: OrderStatus,
    actorGuid: string | null,
    guard: TransitionGuard = {},
    patch: TransitionPatch = {},
    auditMeta: Record<string, string> = {},
  ): Promise<OrderRow> {
    assertTransition(from, to);
    const order = await this.orders.transition(orderId, from, to, client, guard, patch);
    if (!order) throw invalidTransition(from, to);
    await this.afterTransition(client, orderId, actorGuid, from, to, auditMeta);
    return order;
  }

  private async afterTransition(
    client: PoolClient,
    orderId: string,
    actorGuid: string | null,
    from: OrderStatus,
    to: OrderStatus,
    auditMeta: Record<string, string> = {},
  ): Promise<void> {
    if (to === 'COMPLETED' || to === 'CANCELLED') {
      await this.orders.wipeOrderPii(orderId, client);
    }
    await this.audit(client, orderId, actorGuid, from, to, auditMeta);
  }

  private audit(
    client: PoolClient,
    orderId: string,
    actorGuid: string | null,
    from: OrderStatus,
    to: OrderStatus,
    meta: Record<string, string> = {},
  ) {
    return this.orders.insertAudit(orderId, actorGuid, 'ORDER_STATUS_CHANGED', { from, to, ...meta }, client);
  }

  // ─── Idempotency (ADR_010) ───

  private scope(userGuid: string, key: string, operation: string, params: unknown[]): IdempotencyScope {
    return { userGuid, key, operation, requestHash: hashRequest(params) };
  }

  private async findReplay<T>(scope: IdempotencyScope): Promise<T | null> {
    const record = await this.idempotency.find(scope.userGuid, scope.key);
    if (!record) return null;
    assertSameRequest(record, scope);
    return record.response_body as T;
  }

  /**
   * Резерв ключа, дія та збереження відповіді — одна транзакція.
   * Подія про перехід, переданий у `changed`, надсилається лише після коміту; повтор її не дублює.
   */
  private async idempotent<T>(
    scope: IdempotencyScope,
    orderId: string,
    action: (client: PoolClient, changed: (order: OrderStatusSnapshot) => void) => Promise<T>,
    statusCode = 200,
  ): Promise<T> {
    let transitioned: OrderStatusSnapshot | undefined;
    const result = await withTransaction(async (client) => {
      if (!(await this.idempotency.claim(scope, client))) {
        const record = (await this.idempotency.find(scope.userGuid, scope.key, client))!;
        assertSameRequest(record, scope);
        return record.response_body as T;
      }
      const body = await action(client, (order) => {
        transitioned = order;
      });
      await this.idempotency.saveResponse(scope, orderId, statusCode, body, client);
      return body;
    });
    if (transitioned) this.events.statusChanged(transitioned);
    return result;
  }
}

export const ordersService = new OrdersService();
