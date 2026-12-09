import { ordersApi } from '../api/endpoints';
import { ApiError, isRetryable, NetworkError } from '../api/errors';
import { sessionStore } from '../auth/session-store';
import { uuidv4 } from '../lib/uuid';
import { runCompleteJob } from './complete-job';
import { db, type MutationAction, type QueuedMutation } from './db';

export interface NewMutation {
  orderId: string;
  action: MutationAction;
  reason?: string;
  photo?: { buffer: ArrayBuffer; type: string };
}

export type SubmitResult = { status: 'sent'; data?: unknown } | { status: 'queued' };

/** Елемент для UI — без байтів фото та причини спору. */
export type QueueEntry = Pick<QueuedMutation, 'seq' | 'orderId' | 'action' | 'state' | 'error' | 'createdAt'>;

export interface SentEvent {
  item: QueuedMutation;
  data: unknown;
}

const LOCK_NAME = 'nh-mutation-queue';

/**
 * Офлайн-черга переходів FSM (ADR_002, ADR_010). Write-ahead: дія спершу записується в IndexedDB
 * разом з Idempotency-Key і лише потім відправляється. Порядок у межах замовлення — FIFO.
 */
export class MutationQueue {
  private chain: Promise<void> = Promise.resolve();
  private snapshot: QueueEntry[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly sentListeners = new Set<(event: SentEvent) => void>();
  private readonly results = new Map<number, unknown>();

  /** Записує дію та одразу пробує відправити. Відмову сервера (4xx) кидає тому, хто викликав. */
  async submit(input: NewMutation): Promise<SubmitResult> {
    const seq = await this.enqueue(input);
    await this.flush();

    const instance = await db();
    const item = await instance.get('mutations', seq);
    if (!item) {
      const data = this.results.get(seq);
      this.results.delete(seq);
      return { status: 'sent', data };
    }
    if (item.state !== 'failed') return { status: 'queued' };

    // Відмову бачить той, хто натиснув кнопку, тому в черзі вона не лишається
    await instance.delete('mutations', seq);
    await this.refresh();
    const { status, code, message } = item.error!;
    throw new ApiError(status, code, message);
  }

  /** Повторне натискання тієї самої кнопки не створює другий ключ. */
  async enqueue(input: NewMutation): Promise<number> {
    const userGuid = sessionStore.get()?.user.user_guid;
    if (!userGuid) throw new ApiError(401, 'UNAUTHORIZED', 'Увійдіть в акаунт');

    const transaction = (await db()).transaction('mutations', 'readwrite');
    const mine = (await transaction.store.index('userGuid').getAll(userGuid)).filter(
      (item) => item.orderId === input.orderId,
    );
    const duplicate = mine.find((item) => item.action === input.action && item.state !== 'failed');
    if (duplicate) {
      await transaction.done;
      return duplicate.seq;
    }
    // Нова дія замінює відхилені, інакше вони назавжди блокували б чергу цього замовлення
    for (const item of mine) if (item.state === 'failed') await transaction.store.delete(item.seq);

    const record: Omit<QueuedMutation, 'seq'> = {
      ...input,
      userGuid,
      idempotencyKey: uuidv4(),
      state: 'pending',
      attempts: 0,
      createdAt: Date.now(),
    };
    const seq = await transaction.store.add(record as QueuedMutation);
    await transaction.done;
    await this.refresh();
    return seq;
  }

  /** Виклики серіалізуються у вкладці, а між вкладками — через Web Locks. */
  flush(): Promise<void> {
    this.chain = this.chain
      .then(() => this.withLock(() => this.drain()))
      .catch((error: unknown) => console.error('Черга: не вдалося відправити', error));
    return this.chain;
  }

  async retry(seq: number): Promise<void> {
    const instance = await db();
    const item = await instance.get('mutations', seq);
    if (item) await instance.put('mutations', { ...item, state: 'pending', error: undefined });
    await this.refresh();
    await this.flush();
  }

  /** Прибирає дію разом із наступними для того ж замовлення: вони від неї залежать. */
  async dismiss(seq: number): Promise<void> {
    const transaction = (await db()).transaction('mutations', 'readwrite');
    const target = await transaction.store.get(seq);
    if (target) {
      for (const item of await transaction.store.index('userGuid').getAll(target.userGuid)) {
        if (item.orderId === target.orderId && item.seq >= seq) {
          await transaction.store.delete(item.seq);
        }
      }
    }
    await transaction.done;
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const userGuid = sessionStore.get()?.user.user_guid;
    const items = userGuid ? await (await db()).getAllFromIndex('mutations', 'userGuid', userGuid) : [];
    this.snapshot = items.map(({ seq, orderId, action, state, error, createdAt }) => ({ seq, orderId, action, state, error, createdAt }));
    this.listeners.forEach((listener) => listener());
  }

  getSnapshot = (): QueueEntry[] => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  onSent(listener: (event: SentEvent) => void): () => void {
    this.sentListeners.add(listener);
    return () => this.sentListeners.delete(listener);
  }

  private async withLock(task: () => Promise<void>): Promise<void> {
    if (!navigator.locks) return task();
    await navigator.locks.request(LOCK_NAME, task);
  }

  private async drain(): Promise<void> {
    const userGuid = sessionStore.get()?.user.user_guid;
    if (!userGuid) return;
    const instance = await db();
    const blocked = new Set<string>();

    // Записи з однаковим ключем індексу йдуть за первинним ключем, тобто за seq: FIFO зберігається
    for (const item of await instance.getAllFromIndex('mutations', 'userGuid', userGuid)) {
      if (blocked.has(item.orderId)) continue;
      if (item.state === 'failed') {
        blocked.add(item.orderId);
        continue;
      }
      // Вихід або інший акаунт під час відправки: чужі дії не надсилаються
      if (sessionStore.get()?.user.user_guid !== userGuid) break;

      // Запис міг зникнути (вихід, dismiss) — put не повинен його воскрешати
      const save = async () => {
        if (await instance.get('mutations', item.seq)) await instance.put('mutations', item);
      };
      item.state = 'sending';
      item.attempts += 1;
      await save();
      await this.refresh();

      try {
        const data = await this.execute(item, save);
        await instance.delete('mutations', item.seq);
        this.results.set(item.seq, data);
        this.sentListeners.forEach((listener) => listener({ item, data }));
      } catch (error) {
        blocked.add(item.orderId);
        const unauthorized = error instanceof ApiError && error.status === 401;
        if (unauthorized || isRetryable(error)) {
          item.state = 'pending';
          await save();
          // Без мережі або сесії решту пробувати немає сенсу
          if (unauthorized || error instanceof NetworkError) break;
        } else {
          item.state = 'failed';
          item.error =
            error instanceof ApiError
              ? { status: error.status, code: error.code, message: error.message }
              : { status: 0, code: 'INTERNAL_ERROR', message: 'Не вдалося виконати дію' };
          await save();
        }
      }
    }
    await this.refresh();
  }

  private execute(item: QueuedMutation, save: () => Promise<void>): Promise<unknown> {
    const { orderId, idempotencyKey: key } = item;
    switch (item.action) {
      case 'accept':
        // private_details з відповіді не зберігаються
        return ordersApi.accept(orderId, key);
      case 'start':
        return ordersApi.start(orderId, key);
      case 'confirm':
        return ordersApi.confirm(orderId, key);
      case 'cancel':
        return ordersApi.cancel(orderId, key);
      case 'dispute':
        return ordersApi.dispute(orderId, item.reason!, key);
      case 'complete':
        return runCompleteJob(item, save);
    }
  }
}

export const mutationQueue = new MutationQueue();
