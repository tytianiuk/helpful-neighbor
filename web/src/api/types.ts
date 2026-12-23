/** DTO за spec/api-v1.md. Суми — цілі копійки. */
export type OrderStatus =
  | 'PENDING_PAYMENT'
  | 'SEARCHING'
  | 'ACCEPTED'
  | 'IN_PROGRESS'
  | 'PENDING_CONFIRMATION'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'DISPUTED';

export type OrderCategory = 'PET_WALKING' | 'DELIVERY' | 'HOUSEHOLD';
export type DisputeResolution = 'PAYOUT_EXECUTOR' | 'REFUND_CUSTOMER';

export interface SessionUser {
  user_guid: string;
  can_execute: boolean;
  is_moderator: boolean;
}

export interface LoginResult {
  session_token: string;
  expires_in: number;
  user: SessionUser;
}

export interface Profile extends SessionUser {
  full_name: string;
  phone: string | null;
  phone_verified: boolean;
  home_address: string | null;
}

export interface ProfilePatch {
  full_name?: string;
  phone?: string;
  home_address?: string;
}

/** GET /me/export. Містить розшифровані PII: лише в пам'яті, на пристрої не кешується. */
export interface DataExport {
  exported_at: string;
  profile: Profile & { registered_at: string };
  orders_as_customer: Record<string, unknown>[];
  orders_as_executor: Record<string, unknown>[];
  disputes: Record<string, unknown>[];
}

export interface TelegramLink {
  bot_url: string;
  token: string;
  expires_in: number;
  /** true — TELEGRAM_BOT_MODE=mock: справжнього бота немає. */
  mock: boolean;
}

export interface PrivateDetails {
  exact_address: string | null;
  customer_phone: string | null;
}

/** Лише поки холд чекає на оплату (PENDING_PAYMENT, ADR_013). */
export interface PaymentInfo {
  checkout_url: string | null;
  mock: boolean;
}

export interface Order {
  id: string;
  customer_guid: string;
  executor_guid: string | null;
  category: OrderCategory;
  description: string;
  reward_amount: number;
  status: OrderStatus;
  /** Округлені до ~100 м. Лише в пам'яті: в офлайн-знімок не потрапляють. */
  approx_lat?: number;
  approx_lng?: number;
  photo_url: string | null;
  private_details: PrivateDetails | null;
  confirm_deadline_at: string | null;
  /** Лише замовнику й лише в пам'яті. */
  payment?: PaymentInfo;
  /** Лише у GET /orders/{id}; у списках та офлайн-знімках відсутнє. */
  dispute_id?: string | null;
}

export interface CreateOrderInput {
  category: OrderCategory;
  description: string;
  reward_amount: number;
  exact_address: string;
  approx_lat: number;
  approx_lng: number;
}

export interface CreatedOrder {
  id: string;
  status: OrderStatus;
  reward_amount: number;
  search_expires_at: string | null;
  created_at: string;
  payment?: PaymentInfo;
}

export interface NearbyOrder {
  id: string;
  category: OrderCategory;
  reward_amount: number;
  distance_meters: number;
  /** Немає в картці з NEW_NEARBY_ORDER, доки стрічку не перечитано. */
  approx_lat?: number;
  approx_lng?: number;
  /** null — картка щойно з NEW_NEARBY_ORDER, опис ще не перечитано. */
  description: string | null;
  search_expires_at: string | null;
}

export interface Dispute {
  dispute_id: string;
  order_id: string;
  order_status: OrderStatus;
  opened_by_guid: string;
  moderator_guid: string | null;
  reason: string;
  resolution: DisputeResolution | null;
  created_at: string;
  resolved_at: string | null;
  photo_url: string | null;
  /** Лише для модератора-неучасника, поки замовлення в DISPUTED. */
  participant_contacts?: ParticipantContacts;
  /** Лише для модератора. */
  status_history?: StatusHistoryEntry[];
}

export interface StatusHistoryEntry {
  action: 'ORDER_CREATED' | 'ORDER_STATUS_CHANGED';
  created_at: string;
  metadata: { from?: OrderStatus; to?: OrderStatus; dispute_id?: string; resolution?: DisputeResolution };
}

export interface ParticipantContact {
  full_name: string | null;
  phone: string | null;
}

export interface ParticipantContacts {
  customer: ParticipantContact;
  executor: ParticipantContact;
  exact_address: string | null;
}

export interface AdminDispute {
  dispute_id: string;
  order_id: string;
  customer_guid: string;
  executor_guid: string | null;
  category: OrderCategory;
  description: string;
  reward_amount: number;
  reason: string;
  created_at: string;
  photo_url: string | null;
}

export type ServerEvent =
  | { type: 'PHONE_VERIFIED'; payload: { phone: string; phone_verified: boolean; can_execute: boolean } }
  | {
      type: 'NEW_NEARBY_ORDER';
      payload: { order_id: string; category: OrderCategory; reward_amount: number; distance_meters: number };
    }
  | { type: 'ORDER_TAKEN'; payload: { order_id: string } }
  | { type: 'ORDER_STATUS_CHANGED'; payload: { order_id: string; status: OrderStatus; updated_at: string } };
