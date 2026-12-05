import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { disputesApi } from '../../api/endpoints';
import { isRetryable } from '../../api/errors';
import type { DisputeResolution } from '../../api/types';
import { ConfirmDialog, ErrorBanner } from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import { CATEGORY_LABELS, RESOLUTION_LABELS, STATUS_LABELS } from '../../lib/labels';
import { formatMoney } from '../../lib/money';
import { queryKeys } from '../../lib/query-keys';
import { uuidv4 } from '../../lib/uuid';
import { useOpenDisputes } from './DisputesPage';

export function DisputePage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const dispute = useQuery({ queryKey: queryKeys.dispute(id), queryFn: () => disputesApi.get(id) });
  // Опис, категорія й сума є лише в списку модератора
  const summary = useOpenDisputes().data?.items.find((item) => item.dispute_id === id);
  const [choice, setChoice] = useState<DisputeResolution | null>(null);
  // Повтор того самого вердикту йде з тим самим Idempotency-Key
  const keys = useRef(new Map<DisputeResolution, string>());

  const resolve = useMutation({
    mutationFn: (resolution: DisputeResolution) => {
      const key = keys.current.get(resolution) ?? uuidv4();
      keys.current.set(resolution, key);
      return disputesApi.resolve(id, resolution, key);
    },
    onError: (error, resolution) => {
      if (!isRetryable(error)) keys.current.delete(resolution);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.disputes });
      navigate('/moderator');
    },
  });

  const data = dispute.data;
  return (
    <section className="stack">
      <Link to="/moderator">← Спори</Link>
      {dispute.isLoading && <p>Завантаження…</p>}
      <ErrorBanner error={dispute.error ?? resolve.error} />
      {data && (
        <>
          <h1>Спір №{data.dispute_id.slice(0, 8)}</h1>
          <dl className="card">
            {summary && (
              <>
                <dt>Доручення</dt>
                <dd>
                  {CATEGORY_LABELS[summary.category]} · {formatMoney(summary.reward_amount)}
                </dd>
                <dd>{summary.description}</dd>
              </>
            )}
            <dt>Статус замовлення</dt>
            <dd>{STATUS_LABELS[data.order_status]}</dd>
            <dt>Причина</dt>
            <dd>{data.reason}</dd>
            <dt>Відкрито</dt>
            <dd>{formatDateTime(data.created_at)}</dd>
          </dl>
          {data.photo_url ? (
            <a href={data.photo_url} target="_blank" rel="noreferrer">
              <img className="photo" src={data.photo_url} alt="Фотодоказ виконання" />
            </a>
          ) : (
            <p className="muted">Фотозвіту немає.</p>
          )}
          {data.resolution ? (
            <p className="banner banner-info">Вирішено: {RESOLUTION_LABELS[data.resolution]}</p>
          ) : (
            <div className="row">
              {(['PAYOUT_EXECUTOR', 'REFUND_CUSTOMER'] as const).map((value) => (
                <button key={value} type="button" className="button" disabled={resolve.isPending} onClick={() => setChoice(value)}>
                  {RESOLUTION_LABELS[value]}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {choice && (
        <ConfirmDialog
          title="Винести вердикт?"
          confirmLabel={RESOLUTION_LABELS[choice]}
          onCancel={() => setChoice(null)}
          onConfirm={() => {
            setChoice(null);
            resolve.mutate(choice);
          }}
        >
          Рішення остаточне й запускає фінансову операцію.
        </ConfirmDialog>
      )}
    </section>
  );
}
