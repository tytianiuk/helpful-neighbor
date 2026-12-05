import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { ordersApi } from '../../api/endpoints';
import type { Order } from '../../api/types';
import { ErrorBanner, Notice } from '../../components/ui';
import { DEV_TOOLS } from '../../config';
import { checkout } from '../../lib/checkout';
import { queryKeys } from '../../lib/query-keys';

const RETURN_NOTICES: Record<string, string> = {
  success: 'Дякуємо! Чекаємо на підтвердження оплати від банку.',
  cancelled: 'Оплату не завершено. Можна спробувати ще раз.',
};

/** PENDING_PAYMENT: кошти ще не заблоковані. Статус зміниться за вебхуком шлюзу (WS або опитування). */
export function PaymentPanel({ order }: { order: Order }) {
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const payment = order.payment;
  const mock = useMutation({
    mutationFn: (outcome: 'succeeded' | 'failed') => ordersApi.mockPayment(order.id, outcome),
    onSettled: () =>
      Promise.all(
        [queryKeys.order(order.id), queryKeys.orders].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      ),
  });

  return (
    <div className="stack">
      <Notice>{RETURN_NOTICES[params.get('payment') ?? '']}</Notice>
      <p className="muted">Доручення побачать виконавці після блокування коштів. Без оплати за 30 хв його буде скасовано.</p>
      {payment?.checkout_url && (
        <button type="button" className="button" onClick={() => checkout.redirect(payment.checkout_url)}>
          Оплатити
        </button>
      )}
      {DEV_TOOLS && payment?.mock && (
        <div className="dev stack">
          <strong>DEV: mock-шлюз</strong>
          <button type="button" className="button" disabled={mock.isPending} onClick={() => mock.mutate('succeeded')}>
            Оплатити (mock)
          </button>
          <button
            type="button"
            className="button button-secondary"
            disabled={mock.isPending}
            onClick={() => mock.mutate('failed')}
          >
            Відхилити оплату (mock)
          </button>
          <ErrorBanner error={mock.error} />
        </div>
      )}
    </div>
  );
}
