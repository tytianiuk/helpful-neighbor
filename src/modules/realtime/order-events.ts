import type { OrderStatus } from '../orders/order.fsm.js';
import { ConnectionHub, connectionHub } from './connection-hub.js';

export interface OrderStatusSnapshot {
  id: string;
  customer_guid: string;
  executor_guid: string | null;
  status: OrderStatus;
}

/** Викликається лише після коміту переходу FSM. */
export class OrderEvents {
  constructor(private readonly hub: ConnectionHub = connectionHub) {}

  statusChanged(order: OrderStatusSnapshot): void {
    const recipients = [order.customer_guid, ...(order.executor_guid ? [order.executor_guid] : [])];
    this.hub.sendTo(recipients, {
      type: 'ORDER_STATUS_CHANGED',
      payload: { order_id: order.id, status: order.status, updated_at: new Date().toISOString() },
    });
  }
}

export const orderEvents = new OrderEvents();
