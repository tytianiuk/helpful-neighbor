import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { disputesApi } from '../../api/endpoints';
import { ErrorBanner } from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import { CATEGORY_LABELS } from '../../lib/labels';
import { formatMoney } from '../../lib/money';
import { queryKeys } from '../../lib/query-keys';

export function useOpenDisputes() {
  // Події про новий спір для модератора немає, тому опитування
  return useQuery({ queryKey: queryKeys.disputes, queryFn: disputesApi.listOpen, refetchInterval: 30_000 });
}

export function DisputesPage() {
  const disputes = useOpenDisputes();
  const items = disputes.data?.items ?? [];

  return (
    <section className="stack">
      <div className="row between">
        <h1>Відкриті спори</h1>
        <button type="button" className="chip" onClick={() => void disputes.refetch()}>
          Оновити
        </button>
      </div>
      <ErrorBanner error={disputes.error} />
      {disputes.isLoading && <p>Завантаження…</p>}
      {disputes.data && items.length === 0 && <p className="muted">Відкритих спорів немає.</p>}
      <ul className="grid">
        {items.map((item) => (
          <li key={item.dispute_id}>
            <Link to={`/moderator/disputes/${item.dispute_id}`} className="card card-link">
              <span className="row between">
                <strong>{CATEGORY_LABELS[item.category]}</strong>
                <span className="muted">{formatDateTime(item.created_at)}</span>
              </span>
              <span className="clamp">{item.reason}</span>
              <span className="price">{formatMoney(item.reward_amount)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
