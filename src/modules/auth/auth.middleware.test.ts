import type { FastifyRequest } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { findMock, updateCanExecuteMock, findUserMock } = vi.hoisted(() => ({
  findMock: vi.fn(),
  updateCanExecuteMock: vi.fn(),
  findUserMock: vi.fn(),
}));

vi.mock('./session.repository.js', () => ({
  sessionRepository: { find: findMock, updateCanExecute: updateCanExecuteMock },
}));
vi.mock('../users/users.repository.js', () => ({ usersRepository: { findUserById: findUserMock } }));

import { hashSessionToken } from '../../shared/crypto/pii.js';
import { authenticate, requireRole, type AuthContext } from './auth.middleware.js';

const USER_GUID = '550e8400-e29b-41d4-a716-446655440000';
const TOKEN = 'sec_' + 'ab'.repeat(32);

function req(authorization?: string): FastifyRequest {
  return { headers: authorization === undefined ? {} : { authorization } } as unknown as FastifyRequest;
}

function reqWithAuth(auth?: Partial<AuthContext>): FastifyRequest {
  return { headers: {}, auth } as unknown as FastifyRequest;
}

describe('authenticate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['відсутній заголовок', undefined],
    ['порожній заголовок', ''],
    ['інша схема (Basic)', 'Basic dXNlcjpwYXNz'],
    ['Bearer без токена', 'Bearer'],
    ['Bearer з пробілами замість токена', 'Bearer    '],
    ['токен із пробілом усередині', 'Bearer abc def'],
  ])('%s → 401 UNAUTHORIZED без звернення до Redis', async (_name, header) => {
    await expect(authenticate(req(header))).rejects.toMatchObject({ code: 'UNAUTHORIZED', statusCode: 401 });
    expect(findMock).not.toHaveBeenCalled();
  });

  it('сесії немає в Redis (прострочена або видалена) → 401', async () => {
    findMock.mockResolvedValue(null);
    await expect(authenticate(req(`Bearer ${TOKEN}`))).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('шукає сесію за SHA-256 хешем, а не за сирим токеном', async () => {
    findMock.mockResolvedValue({ userGuid: USER_GUID, canExecute: false, isModerator: false });
    await authenticate(req(`Bearer ${TOKEN}`));

    expect(findMock).toHaveBeenCalledWith(hashSessionToken(TOKEN));
    expect(findMock).not.toHaveBeenCalledWith(TOKEN);
  });

  it('заповнює request.auth: user_guid, token_hash, role', async () => {
    findMock.mockResolvedValue({ userGuid: USER_GUID, canExecute: false, isModerator: false });
    const request = req(`Bearer ${TOKEN}`);

    await authenticate(request);

    expect(request.auth).toEqual({
      userGuid: USER_GUID,
      tokenHash: hashSessionToken(TOKEN),
      role: 'CUSTOMER',
      canExecute: false,
      isModerator: false,
    });
  });

  it.each([
    [{ canExecute: false, isModerator: false }, 'CUSTOMER'],
    [{ canExecute: true, isModerator: false }, 'EXECUTOR'],
    [{ canExecute: false, isModerator: true }, 'MODERATOR'],
    [{ canExecute: true, isModerator: true }, 'MODERATOR'],
  ])('роль для %j → %s', async (flags, role) => {
    findMock.mockResolvedValue({ userGuid: USER_GUID, ...flags });
    const request = req(`Bearer ${TOKEN}`);
    await authenticate(request);
    expect(request.auth.role).toBe(role);
  });

  it('схема Bearer нечутлива до регістру', async () => {
    findMock.mockResolvedValue({ userGuid: USER_GUID, canExecute: false, isModerator: false });
    await expect(authenticate(req(`bearer ${TOKEN}`))).resolves.toBeUndefined();
  });

  it('збій Redis пробрасується (не маскується під валідну сесію)', async () => {
    findMock.mockRejectedValue(new Error('redis down'));
    await expect(authenticate(req(`Bearer ${TOKEN}`))).rejects.toThrow('redis down');
  });
});

describe('requireRole', () => {
  const base = { userGuid: USER_GUID, tokenHash: 'h' };

  it('без автентифікації → 401', async () => {
    await expect(requireRole('CUSTOMER')(reqWithAuth(undefined))).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('CUSTOMER: достатньо автентифікації', async () => {
    const auth = { ...base, role: 'CUSTOMER', canExecute: false, isModerator: false } as const;
    await expect(requireRole('CUSTOMER')(reqWithAuth(auth))).resolves.toBeUndefined();
  });

  it('EXECUTOR без can_execute → 422 EXECUTOR_NOT_VERIFIED', async () => {
    const auth = { ...base, role: 'CUSTOMER', canExecute: false, isModerator: false } as const;
    await expect(requireRole('EXECUTOR')(reqWithAuth(auth))).rejects.toMatchObject({
      code: 'EXECUTOR_NOT_VERIFIED',
      statusCode: 422,
    });
  });

  it('телефон підтверджено після входу: can_execute береться з БД і оновлює сесію', async () => {
    findUserMock.mockResolvedValueOnce({ can_execute: true, is_anonymized: false });
    const auth: AuthContext = { ...base, role: 'CUSTOMER', canExecute: false, isModerator: false };

    await expect(requireRole('EXECUTOR')(reqWithAuth(auth))).resolves.toBeUndefined();

    expect(updateCanExecuteMock).toHaveBeenCalledWith('h', true);
    expect(auth).toMatchObject({ canExecute: true, role: 'EXECUTOR' });
  });

  it('анонімізований акаунт не отримує роль виконавця з БД', async () => {
    findUserMock.mockResolvedValueOnce({ can_execute: true, is_anonymized: true });
    const auth = { ...base, role: 'CUSTOMER', canExecute: false, isModerator: false } as const;

    await expect(requireRole('EXECUTOR')(reqWithAuth(auth))).rejects.toMatchObject({ code: 'EXECUTOR_NOT_VERIFIED' });
  });

  it('EXECUTOR з can_execute → пропускає', async () => {
    const auth = { ...base, role: 'EXECUTOR', canExecute: true, isModerator: false } as const;
    await expect(requireRole('EXECUTOR')(reqWithAuth(auth))).resolves.toBeUndefined();
  });

  it('MODERATOR без is_moderator → 403 FORBIDDEN', async () => {
    const auth = { ...base, role: 'EXECUTOR', canExecute: true, isModerator: false } as const;
    await expect(requireRole('MODERATOR')(reqWithAuth(auth))).rejects.toMatchObject({
      code: 'FORBIDDEN',
      statusCode: 403,
    });
  });

  it('MODERATOR з is_moderator → пропускає', async () => {
    const auth = { ...base, role: 'MODERATOR', canExecute: false, isModerator: true } as const;
    await expect(requireRole('MODERATOR')(reqWithAuth(auth))).resolves.toBeUndefined();
  });
});