/** Мінімум, потрібний хабу від WebSocket (сумісний із `ws`). */
export interface HubSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface ServerEvent {
  type: string;
  payload: Record<string, unknown>;
}

const OPEN = 1;
const POLICY_VIOLATION = 1008;

/**
 * З'єднання /ws/v1 у пам'яті процесу: userGuid → сокети (кілька пристроїв).
 * Для кількох інстансів знадобиться зовнішня шина.
 */
export class ConnectionHub {
  private readonly users = new Map<string, Map<HubSocket, string>>();

  add(userGuid: string, tokenHash: string, socket: HubSocket): void {
    const sockets = this.users.get(userGuid) ?? new Map<HubSocket, string>();
    sockets.set(socket, tokenHash);
    this.users.set(userGuid, sockets);
  }

  remove(userGuid: string, socket: HubSocket): void {
    const sockets = this.users.get(userGuid);
    sockets?.delete(socket);
    if (sockets?.size === 0) this.users.delete(userGuid);
  }

  sendTo(userGuids: Iterable<string>, event: ServerEvent): void {
    const data = JSON.stringify(event);
    for (const userGuid of new Set(userGuids)) {
      for (const socket of this.users.get(userGuid)?.keys() ?? []) {
        if (socket.readyState !== OPEN) continue;
        try {
          socket.send(data);
        } catch (err) {
          console.error('Realtime: не вдалося надіслати подію:', err);
        }
      }
    }
  }

  /** Logout: закриває з'єднання, відкриті цією сесією. */
  disconnectSession(userGuid: string, tokenHash: string): void {
    this.disconnect(userGuid, (hash) => hash === tokenHash);
  }

  /** GDPR-видалення: закриває всі з'єднання користувача. */
  disconnectUser(userGuid: string): void {
    this.disconnect(userGuid, () => true);
  }

  private disconnect(userGuid: string, matches: (tokenHash: string) => boolean): void {
    for (const [socket, tokenHash] of [...(this.users.get(userGuid) ?? [])]) {
      if (!matches(tokenHash)) continue;
      this.remove(userGuid, socket);
      socket.close(POLICY_VIOLATION, 'Session closed');
    }
  }
}

export const connectionHub = new ConnectionHub();
