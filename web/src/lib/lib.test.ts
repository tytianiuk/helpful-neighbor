import { describe, expect, it } from 'vitest';
import type { OrderStatus, Profile } from '../api/types';
import { profilePatch } from '../features/profile/ProfilePage';
import { isValidPoint } from '../geo/presets';
import { customerActions, executorActions } from './actions';
import { formatRemaining } from './format';
import { formatMoney, parseHryvnia } from './money';

describe('гроші — лише цілі копійки', () => {
  it.each([
    ['250', 25000],
    ['250,5', 25050],
    ['0.07', 7],
    ['1 000,99', 100099],
    ['19,99', 1999],
  ])('%s → %i', (input, expected) => expect(parseHryvnia(input)).toBe(expected));

  it.each(['', '0', '-5', '1.234', 'abc', '99999999', '1,'])('відхиляє «%s»', (input) =>
    expect(parseHryvnia(input)).toBeNull(),
  );

  it('форматує без float', () => {
    expect(formatMoney(25005)).toBe('250,05 грн');
    expect(formatMoney(7)).toBe('0,07 грн');
  });
});

describe('доступні дії за FSM', () => {
  const NOW = Date.parse('2026-12-02T01:00:00Z');
  const future = '2026-12-02T03:00:00Z';
  const past = '2026-12-02T00:59:00Z';

  it.each<[OrderStatus, string[], string[]]>([
    ['PENDING_PAYMENT', [], []],
    ['SEARCHING', ['cancel'], []],
    ['ACCEPTED', [], ['start', 'refuse']],
    ['IN_PROGRESS', [], ['complete']],
    ['PENDING_CONFIRMATION', ['confirm', 'dispute'], []],
    ['COMPLETED', [], []],
    ['CANCELLED', [], []],
    ['DISPUTED', [], []],
  ])('%s', (status, customer, executor) => {
    expect(customerActions(status, future, NOW)).toEqual(customer);
    expect(executorActions(status)).toEqual(executor);
  });

  it('після 2-годинного вікна спір недоступний', () => {
    expect(customerActions('PENDING_CONFIRMATION', past, NOW)).toEqual(['confirm']);
  });

  it('старт у черзі відкриває фотозвіт', () => {
    expect(executorActions('ACCEPTED', true)).toEqual(['complete']);
  });
});

describe('допоміжне', () => {
  it('PATCH містить лише змінені непорожні поля', () => {
    const profile = { full_name: 'Олена', phone: '+380671234567', home_address: null } as Profile;
    expect(profilePatch(profile, { full_name: 'Олена', phone: '+380671234567', home_address: '' })).toEqual({});
    expect(profilePatch(profile, { full_name: ' Олег ', phone: '+380671234567', home_address: 'вул. 1' })).toEqual({
      full_name: 'Олег',
      home_address: 'вул. 1',
    });
  });

  it('таймер і межі координат', () => {
    expect(formatRemaining(65_000)).toBe('1:05');
    expect(formatRemaining(3_725_000)).toBe('1:02:05');
    expect(isValidPoint({ lat: 50.45, lng: 30.52 })).toBe(true);
    expect(isValidPoint({ lat: 89, lng: 30 })).toBe(false);
    expect(isValidPoint({ lat: Number.NaN, lng: 30 })).toBe(false);
  });
});
