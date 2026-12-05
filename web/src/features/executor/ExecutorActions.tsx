import { useState } from 'react';
import type { Order } from '../../api/types';
import { ConfirmDialog } from '../../components/ui';
import { executorActions } from '../../lib/actions';
import type { MutationAction } from '../../offline/db';
import { PhotoReport } from './PhotoReport';

export function ExecutorActions(props: {
  order: Order;
  queued: MutationAction[];
  busy: boolean;
  onRun(action: 'start' | 'cancel' | 'complete', photo?: { buffer: ArrayBuffer; type: string }): void;
}) {
  const [refusing, setRefusing] = useState(false);
  const startQueued = props.queued.includes('start');
  // Відмова або фотозвіт у черзі — нових дій уже немає
  const finished = props.queued.includes('cancel') || props.queued.includes('complete');
  const actions = finished ? [] : executorActions(props.order.status, startQueued);

  return (
    <div className="stack">
      {actions.includes('start') && (
        <button type="button" className="button" disabled={props.busy} onClick={() => props.onRun('start')}>
          Я на місці, почати
        </button>
      )}
      {actions.includes('refuse') && (
        <button type="button" className="button button-danger" disabled={props.busy} onClick={() => setRefusing(true)}>
          Відмовитися
        </button>
      )}
      {actions.includes('complete') && <PhotoReport busy={props.busy} onSubmit={(photo) => props.onRun('complete', photo)} />}

      {refusing && (
        <ConfirmDialog
          title="Відмовитися від доручення?"
          confirmLabel="Відмовитися"
          danger
          onCancel={() => setRefusing(false)}
          onConfirm={() => {
            setRefusing(false);
            props.onRun('cancel');
          }}
        >
          Доручення буде скасовано, кошти повернуться замовнику.
        </ConfirmDialog>
      )}
    </div>
  );
}
