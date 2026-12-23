import { useRegisterSW } from 'virtual:pwa-register/react';

/** Реєструє Service Worker і пропонує оновитися, не перериваючи роботу. */
export function UpdatePrompt() {
  const {
    needRefresh: [needRefresh],
    updateServiceWorker,
  } = useRegisterSW();

  if (!needRefresh) return null;
  return (
    <div className="update card" role="status">
      <span>Доступна нова версія</span>
      <button type="button" className="button" onClick={() => void updateServiceWorker(true)}>
        Оновити
      </button>
    </div>
  );
}
