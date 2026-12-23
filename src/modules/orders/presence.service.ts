import { AppError } from '../../shared/errors/app-error.js';
import { UsersRepository, usersRepository } from '../users/users.repository.js';
import { ONLINE_TTL_SECONDS, PresenceRepository, presenceRepository } from './presence.repository.js';

export class PresenceService {
  constructor(
    private readonly presence: PresenceRepository = presenceRepository,
    private readonly users: UsersRepository = usersRepository,
  ) {}

  async goOnline(userGuid: string, lat: number, lng: number) {
    await this.updateLocation(userGuid, lat, lng);
    return { status: 'ONLINE' as const, ttl_seconds: ONLINE_TTL_SECONDS };
  }

  async goOffline(userGuid: string) {
    await this.requireVerifiedExecutor(userGuid);
    await this.presence.setOffline(userGuid);
    return { status: 'OFFLINE' as const, ttl_seconds: 0 };
  }

  async updateLocation(userGuid: string, lat: number, lng: number): Promise<void> {
    await this.requireVerifiedExecutor(userGuid);
    await this.presence.setOnline(userGuid, lat, lng);
  }

  /** PING_LOCATION: на відміну від POST /executor/location, офлайн-виконавця на лінію не повертає. */
  async pingLocation(userGuid: string, lat: number, lng: number): Promise<boolean> {
    await this.requireVerifiedExecutor(userGuid);
    return this.presence.refreshIfOnline(userGuid, lat, lng);
  }

  private async requireVerifiedExecutor(userGuid: string): Promise<void> {
    const user = await this.users.findUserById(userGuid);
    if (!user || user.is_anonymized) {
      throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
    }
    if (!user.can_execute) {
      throw new AppError('EXECUTOR_NOT_VERIFIED', 'Підтвердіть номер телефону, щоб вийти на лінію');
    }
  }
}

export const presenceService = new PresenceService();
