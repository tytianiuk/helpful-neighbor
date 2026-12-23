import type { ServerEvent } from '../api/types';

export type RealtimeStatus = 'connecting' | 'open' | 'closed';

export interface RealtimeHandlers {
  onEvent(event: ServerEvent): void;
  onStatus(status: RealtimeStatus): void;
  /** Повторне з'єднання: події могли загубитися (ADR_011), стан треба перечитати. */
  onReconnect(): void;
  /** Сервер закрив 1008 або handshake постійно падає — перевірити сесію через REST. */
  onAuthSuspect(): void;
}

const MAX_DELAY_MS = 30_000;
const EVENT_TYPES = ['PHONE_VERIFIED', 'NEW_NEARBY_ORDER', 'ORDER_TAKEN', 'ORDER_STATUS_CHANGED'];

export const reconnectDelay = (attempt: number, random = Math.random()): number =>
  Math.round(Math.min(1000 * 2 ** attempt, MAX_DELAY_MS) * (0.75 + random * 0.25));

/** Клієнт /ws/v1 з автоматичним перепідключенням. URL з токеном ніде не логується. */
export class RealtimeClient {
  private socket: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private connected = false;
  private stopped = true;

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly handlers: RealtimeHandlers,
    private readonly Socket: typeof WebSocket = WebSocket,
  ) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.socket?.close(1000);
    this.socket = null;
  }

  /** Мережа повернулась або вкладку відкрили: не чекати backoff. */
  wake(): void {
    if (this.stopped || this.socket) return;
    clearTimeout(this.timer);
    this.connect();
  }

  send(type: 'PING_LOCATION', payload: { lat: number; lng: number }): boolean {
    if (this.socket?.readyState !== 1) return false;
    this.socket.send(JSON.stringify({ type, payload }));
    return true;
  }

  private connect(): void {
    this.handlers.onStatus('connecting');
    const socket = new this.Socket(`${this.url}?token=${encodeURIComponent(this.token)}`);
    this.socket = socket;

    socket.onopen = () => {
      this.attempt = 0;
      this.handlers.onStatus('open');
      if (this.connected) this.handlers.onReconnect();
      this.connected = true;
    };
    socket.onmessage = (message: MessageEvent) => {
      const event = parseEvent(String(message.data));
      if (event) this.handlers.onEvent(event);
    };
    socket.onclose = (close: CloseEvent) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.handlers.onStatus('closed');
      if (this.stopped) return;
      // Браузер не показує 401 на handshake (код 1006), тому перевіряємо і після кількох невдач
      if (close.code === 1008 || this.attempt === 3) this.handlers.onAuthSuspect();
      this.timer = setTimeout(() => this.connect(), reconnectDelay(this.attempt++));
    };
  }
}

export function parseEvent(raw: string): ServerEvent | null {
  try {
    const data = JSON.parse(raw) as ServerEvent;
    return EVENT_TYPES.includes(data?.type) && typeof data.payload === 'object' ? data : null;
  } catch {
    return null;
  }
}
