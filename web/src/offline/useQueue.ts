import { useSyncExternalStore } from 'react';
import { mutationQueue, type QueueEntry } from './queue';

export const ACTION_LABELS: Record<QueueEntry['action'], string> = {
  accept: 'Прийняття',
  start: 'Старт виконання',
  complete: 'Фотозвіт',
  confirm: 'Підтвердження',
  dispute: 'Відкриття спору',
  cancel: 'Скасування',
};

export function useQueue(): QueueEntry[] {
  return useSyncExternalStore(mutationQueue.subscribe, mutationQueue.getSnapshot);
}
