import type { DisputeResolution, OrderCategory, OrderStatus } from '../api/types';

export const STATUS_LABELS: Record<OrderStatus, string> = {
  PENDING_PAYMENT: 'Оплата',
  SEARCHING: 'Пошук виконавця',
  ACCEPTED: 'Прийнято',
  IN_PROGRESS: 'В роботі',
  PENDING_CONFIRMATION: 'Очікує підтвердження',
  COMPLETED: 'Завершено',
  CANCELLED: 'Скасовано',
  DISPUTED: 'Спір',
};

export const CATEGORY_LABELS: Record<OrderCategory, string> = {
  PET_WALKING: 'Вигул тварин',
  DELIVERY: 'Доставка',
  HOUSEHOLD: 'Побутова допомога',
};

export const RESOLUTION_LABELS: Record<DisputeResolution, string> = {
  PAYOUT_EXECUTOR: 'Виплатити виконавцю',
  REFUND_CUSTOMER: 'Повернути кошти замовнику',
};
