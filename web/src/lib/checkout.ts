/** Перехід на сторінку оплати шлюзу (ADR_013). Об'єкт — щоб тести могли підмінити навігацію. */
export const checkout = {
  assign: (url: string): void => window.location.assign(url),

  /** Лише https: інші схеми з відповіді сервера не відкриваються. */
  redirect(url: string | null | undefined): boolean {
    if (!url?.startsWith('https://')) return false;
    checkout.assign(url);
    return true;
  },
};
