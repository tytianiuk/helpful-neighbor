import { useState } from 'react';
import type { Order } from '../../api/types';
import { ConfirmDialog, useNow } from '../../components/ui';
import { customerActions } from '../../lib/actions';
import type { MutationAction } from '../../offline/db';

export function CustomerActions(props: {
  order: Order;
  queued: MutationAction[];
  busy: boolean;
  onRun(action: 'confirm' | 'cancel' | 'dispute', reason?: string): void;
}) {
  const [dialog, setDialog] = useState<'confirm' | 'cancel' | 'dispute' | null>(null);
  const [reason, setReason] = useState('');
  const now = useNow();
  const actions = customerActions(props.order.status, props.order.confirm_deadline_at, now);
  // Поки одна дія чекає в черзі, суперечливу додати не можна
  const disabled = props.busy || props.queued.length > 0;

  const run = (action: 'confirm' | 'cancel' | 'dispute') => {
    setDialog(null);
    props.onRun(action, action === 'dispute' ? reason.trim() : undefined);
  };

  return (
    <div className="stack">
      {actions.includes('confirm') && (
        <button type="button" className="button" disabled={disabled} onClick={() => setDialog('confirm')}>
          Підтвердити виконання
        </button>
      )}
      {actions.includes('dispute') && (
        <button type="button" className="button button-secondary" disabled={disabled} onClick={() => setDialog('dispute')}>
          Відкрити спір
        </button>
      )}
      {actions.includes('cancel') && (
        <button type="button" className="button button-danger" disabled={disabled} onClick={() => setDialog('cancel')}>
          Скасувати доручення
        </button>
      )}

      {dialog === 'confirm' && (
        <ConfirmDialog title="Підтвердити виконання?" confirmLabel="Підтвердити" onConfirm={() => run('confirm')} onCancel={() => setDialog(null)}>
          Кошти буде списано та виплачено виконавцю.
        </ConfirmDialog>
      )}
      {dialog === 'cancel' && (
        <ConfirmDialog title="Скасувати доручення?" confirmLabel="Скасувати доручення" danger onConfirm={() => run('cancel')} onCancel={() => setDialog(null)}>
          Заблоковані кошти буде повернено.
        </ConfirmDialog>
      )}
      {dialog === 'dispute' && (
        <ConfirmDialog
          title="Відкрити спір"
          confirmLabel="Відкрити спір"
          danger
          disabled={!reason.trim()}
          onConfirm={() => run('dispute')}
          onCancel={() => setDialog(null)}
        >
          <label>
            Причина
            <textarea rows={4} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
        </ConfirmDialog>
      )}
    </div>
  );
}
