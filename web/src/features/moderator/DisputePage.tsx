import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { disputesApi } from '../../api/endpoints';
import { isRetryable } from '../../api/errors';
import type { DisputeResolution, ParticipantContact, ParticipantContacts, StatusHistoryEntry } from '../../api/types';
import { useAuth } from '../../auth/AuthProvider';
import { ConfirmDialog, ErrorBanner, Notice } from '../../components/ui';
import { formatDateTime } from '../../lib/format';
import { CATEGORY_LABELS, RESOLUTION_LABELS, STATUS_LABELS } from '../../lib/labels';
import { formatMoney } from '../../lib/money';
import { queryKeys } from '../../lib/query-keys';
import { uuidv4 } from '../../lib/uuid';
import { useOpenDisputes } from './DisputesPage';

function Contact({ role, contact }: { role: string; contact: ParticipantContact }) {
  return (
    <>
      <dt>{role}</dt>
      <dd>{contact.full_name ?? 'Дані видалено'}</dd>
      <dd>
        {contact.phone ? (
          <a className="tel-link" href={`tel:${contact.phone}`}>
            {contact.phone}
          </a>
        ) : (
          'Телефон не вказано'
        )}
      </dd>
    </>
  );
}

function Contacts({ contacts }: { contacts: ParticipantContacts }) {
  return (
    <section className="card" aria-labelledby="dispute-contacts">
      <h2 id="dispute-contacts">Контакти учасників</h2>
      <dl>
        <Contact role="Замовник" contact={contacts.customer} />
        <Contact role="Виконавець" contact={contacts.executor} />
        <dt>Адреса доручення</dt>
        <dd>{contacts.exact_address ?? 'Адреса недоступна'}</dd>
      </dl>
    </section>
  );
}

function History({ entries }: { entries: StatusHistoryEntry[] }) {
  return (
    <section className="card" aria-labelledby="dispute-history">
      <h2 id="dispute-history">Хронологія подій</h2>
      <ol className="history">
        {entries.map(({ action, created_at, metadata }, index) => (
          <li key={index}>
            <time className="muted" dateTime={created_at}>
              {formatDateTime(created_at)}
            </time>
            <div>
              {action === 'ORDER_CREATED'
                ? 'Доручення створено'
                : [metadata.from, metadata.to].map((status) => status && STATUS_LABELS[status]).join(' → ')}
              {metadata.resolution && ` · вердикт: ${RESOLUTION_LABELS[metadata.resolution]}`}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function DisputePage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const dispute = useQuery({
    queryKey: queryKeys.dispute(id),
    queryFn: () => disputesApi.get(id),
    // Контакти не лишаються в пам'яті після виходу зі сторінки; кожне читання потрапляє в аудит
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  // Опис, категорія, сума й учасники є лише в списку модератора
  const openDisputes = useOpenDisputes();
  const summary = openDisputes.data?.items.find((item) => item.dispute_id === id);
  const userGuid = useAuth().user?.user_guid;
  // Лише підказка інтерфейсу: власний спір сервер у будь-якому разі відхиляє з 403
  const isOwnDispute = !!summary && (summary.customer_guid === userGuid || summary.executor_guid === userGuid);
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
          {data.participant_contacts && <Contacts contacts={data.participant_contacts} />}
          {data.photo_url ? (
            <a href={data.photo_url} target="_blank" rel="noreferrer">
              <img className="photo" src={data.photo_url} alt="Фотодоказ виконання" />
            </a>
          ) : (
            <p className="muted">Фотозвіту немає.</p>
          )}
          {data.status_history && <History entries={data.status_history} />}
          {data.resolution ? (
            <p className="banner banner-info">Вирішено: {RESOLUTION_LABELS[data.resolution]}</p>
          ) : openDisputes.isLoading ? null : isOwnDispute ? (
            <Notice>Ви не можете розглядати власний спір: вердикт має винести інший модератор.</Notice>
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
