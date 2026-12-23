import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Order, OrderStatus } from '../../api/types';
import { CustomerActions } from '../customer/CustomerActions';
import { ExecutorActions } from '../executor/ExecutorActions';

afterEach(cleanup);

const order = (status: OrderStatus, deadline: string | null = null): Order => ({
  id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  customer_guid: 'c',
  executor_guid: 'e',
  category: 'DELIVERY',
  description: 'd',
  reward_amount: 100,
  status,
  photo_url: null,
  private_details: null,
  confirm_deadline_at: deadline,
});
const button = (name: string | RegExp) => screen.queryByRole('button', { name });
const inFuture = () => new Date(Date.now() + 3_600_000).toISOString();

describe('кнопки замовника', () => {
  it('у PENDING_CONFIRMATION: confirm і dispute з обов’язковою причиною', () => {
    const onRun = vi.fn();
    render(<CustomerActions order={order('PENDING_CONFIRMATION', inFuture())} queued={[]} busy={false} onRun={onRun} />);
    expect(button('Скасувати доручення')).toBeNull();

    fireEvent.click(button('Відкрити спір')!);
    const dialog = screen.getByRole('dialog');
    const submit = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Відкрити спір')!;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Причина'), { target: { value: '  не те  ' } });
    fireEvent.click(submit);
    expect(onRun).toHaveBeenCalledWith('dispute', 'не те');
  });

  it('confirm вимагає підтвердження в діалозі', () => {
    const onRun = vi.fn();
    render(<CustomerActions order={order('PENDING_CONFIRMATION', inFuture())} queued={[]} busy={false} onRun={onRun} />);
    fireEvent.click(button('Підтвердити виконання')!);
    expect(onRun).not.toHaveBeenCalled();
    fireEvent.click(button('Підтвердити')!);
    expect(onRun).toHaveBeenCalledWith('confirm', undefined);
  });

  it('SEARCHING — лише скасування; ACCEPTED — жодних дій', () => {
    const { rerender } = render(<CustomerActions order={order('SEARCHING')} queued={[]} busy={false} onRun={vi.fn()} />);
    expect(button('Скасувати доручення')).not.toBeNull();
    expect(button('Підтвердити виконання')).toBeNull();
    rerender(<CustomerActions order={order('ACCEPTED')} queued={[]} busy={false} onRun={vi.fn()} />);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('поки дія в черзі, кнопки вимкнені', () => {
    render(<CustomerActions order={order('PENDING_CONFIRMATION', inFuture())} queued={['confirm']} busy={false} onRun={vi.fn()} />);
    expect((button('Відкрити спір') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('кнопки виконавця', () => {
  const view = (status: OrderStatus, queued: ('start' | 'complete' | 'cancel')[] = []) =>
    render(<ExecutorActions order={order(status)} queued={queued} busy={false} onRun={vi.fn()} />);

  it('ACCEPTED: старт і відмова', () => {
    view('ACCEPTED');
    expect(button('Я на місці, почати')).not.toBeNull();
    expect(button('Відмовитися')).not.toBeNull();
    expect(button('Здати роботу')).toBeNull();
  });

  it('старт у черзі: вже можна здати фото', () => {
    view('ACCEPTED', ['start']);
    expect(button('Здати роботу')).not.toBeNull();
    expect(button('Я на місці, почати')).toBeNull();
  });

  it.each([
    ['IN_PROGRESS', ['complete']],
    ['ACCEPTED', ['cancel']],
    ['PENDING_CONFIRMATION', []],
  ] as const)('%s з чергою %j — без дій', (status, queued) => {
    view(status, [...queued]);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });
});
