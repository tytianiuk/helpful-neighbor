import type { OrderStatus } from '../orders/order.fsm.js';
import type { OrderCategory } from '../orders/orders.repository.js';
import { PresenceRepository, presenceRepository, type NearbyExecutor } from '../orders/presence.repository.js';
import { ConnectionHub, connectionHub } from './connection-hub.js';

export interface OrderStatusSnapshot {
  id: string;
  customer_guid: string;
  executor_guid: string | null;
  status: OrderStatus;
}

/** Без опису, адреси та PII: лише те, що потрібно для картки в стрічці. */
export interface NearbyOrderSnapshot {
  id: string;
  customer_guid: string;
  executor_guid: string | null;
  category: OrderCategory;
  reward_amount: number;
  approx_lat: number;
  approx_lng: number;
}

export const NEARBY_RADIUS_METERS = 2000;

/** Викликається лише після коміту переходу FSM. */
export class OrderEvents {
  constructor(
    private readonly hub: ConnectionHub = connectionHub,
    private readonly presence: PresenceRepository = presenceRepository,
  ) {}

  statusChanged(order: OrderStatusSnapshot): void {
    const recipients = [order.customer_guid, ...(order.executor_guid ? [order.executor_guid] : [])];
    this.hub.sendTo(recipients, {
      type: 'ORDER_STATUS_CHANGED',
      payload: { order_id: order.id, status: order.status, updated_at: new Date().toISOString() },
    });
  }

  /** Нове доручення в SEARCHING — онлайн-виконавцям у радіусі 2 км. Не кидає помилок. */
  async newNearbyOrder(order: NearbyOrderSnapshot): Promise<void> {
    await this.toNearby(order, 'NEW_NEARBY_ORDER', ({ userGuid, distanceMeters }) => {
      this.hub.sendTo([userGuid], {
        type: 'NEW_NEARBY_ORDER',
        payload: {
          order_id: order.id,
          category: order.category,
          reward_amount: order.reward_amount,
          distance_meters: distanceMeters,
        },
      });
    });
  }

  /** Доручення прийнято — решта виконавців поблизу прибирає його зі стрічки. Не кидає помилок. */
  async orderTaken(order: NearbyOrderSnapshot): Promise<void> {
    await this.toNearby(order, 'ORDER_TAKEN', ({ userGuid }) => {
      this.hub.sendTo([userGuid], { type: 'ORDER_TAKEN', payload: { order_id: order.id } });
    });
  }

  /** Учасники замовлення виключаються. Збій Redis не впливає на вже зафіксований перехід. */
  private async toNearby(
    order: NearbyOrderSnapshot,
    event: string,
    send: (executor: NearbyExecutor) => void,
  ): Promise<void> {
    try {
      const nearby = await this.presence.findOnlineNearby(order.approx_lat, order.approx_lng, NEARBY_RADIUS_METERS);
      for (const executor of nearby) {
        if (executor.userGuid !== order.customer_guid && executor.userGuid !== order.executor_guid) send(executor);
      }
    } catch (err) {
      console.error(`Realtime: не вдалося розіслати ${event} для замовлення ${order.id}:`, err);
    }
  }
}

export const orderEvents = new OrderEvents();
