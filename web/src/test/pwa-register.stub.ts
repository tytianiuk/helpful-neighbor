/** Заміна virtual:pwa-register/react у тестах: плагін PWA там не підключається. */
export const useRegisterSW = () => ({
  needRefresh: [false, () => undefined] as const,
  updateServiceWorker: async () => undefined,
});
