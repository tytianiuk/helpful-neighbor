import { useQuery } from '@tanstack/react-query';
import { disputesApi } from '../../api/endpoints';
import { ErrorBanner } from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import { RESOLUTION_LABELS } from '../../lib/labels';
import { queryKeys } from '../../lib/query-keys';

/**
 * Спір очима учасника замовлення. Ключ запиту лежить під queryKeys.disputes,
 * тому ORDER_STATUS_CHANGED перечитує картку (realtime/apply-event.ts).
 */
export function DisputeCard({ disputeId }: { disputeId: string }) {
  const { data, error, isLoading } = useQuery({
    queryKey: queryKeys.dispute(disputeId),
    queryFn: () => disputesApi.get(disputeId),
  });

  return (
    <section className="card" aria-labelledby="order-dispute">
      <h2 id="order-dispute">Деталі спору</h2>
      {isLoading && <p>Завантаження…</p>}
      <ErrorBanner error={error} />
      {data && (
        <dl>
          <dt>Причина відкриття</dt>
          <dd>{data.reason}</dd>
          <dt>Відкрито</dt>
          <dd>{formatDateTime(data.created_at)}</dd>
          <dt>Статус розгляду</dt>
          <dd>{data.resolution ? 'Розгляд завершено' : 'На розгляді модератора'}</dd>
          {data.resolution && (
            <>
              <dt>Вердикт модератора</dt>
              <dd>{RESOLUTION_LABELS[data.resolution]}</dd>
            </>
          )}
          {data.resolved_at && (
            <>
              <dt>Вирішено</dt>
              <dd>{formatDateTime(data.resolved_at)}</dd>
            </>
          )}
        </dl>
      )}
    </section>
  );
}
