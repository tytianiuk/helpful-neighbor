import { mutationQueue } from './queue';

const RETRY_INTERVAL_MS = 5_000; // nfr.md §3: синхронізація протягом 10 с після відновлення зв'язку

/** navigator.onLine ненадійний, тому крім подій є таймер, поки в черзі щось чекає. */
export function startQueueTriggers(): () => void {
  const flush = () => void mutationQueue.flush();
  const onVisible = () => {
    if (document.visibilityState === 'visible') flush();
  };
  window.addEventListener('online', flush);
  document.addEventListener('visibilitychange', onVisible);
  const timer = setInterval(() => {
    if (mutationQueue.getSnapshot().some((item) => item.state !== 'failed')) flush();
  }, RETRY_INTERVAL_MS);

  void mutationQueue.refresh().then(flush);

  return () => {
    window.removeEventListener('online', flush);
    document.removeEventListener('visibilitychange', onVisible);
    clearInterval(timer);
  };
}
