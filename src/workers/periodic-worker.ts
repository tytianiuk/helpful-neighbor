/** Прохід воркера; `shouldStop` дає змогу перервати довгий пакет під час зупинки сервера. */
export type WorkerTask = (shouldStop: () => boolean) => Promise<number>;

/** Періодичний запуск без накладання проходів: наступний планується після завершення поточного. */
export class PeriodicWorker {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<number> | undefined;
  private started = false;
  private stopping = false;

  constructor(
    readonly name: string,
    readonly intervalMs: number,
    private readonly task: WorkerTask,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.schedule();
  }

  /** Скасовує таймер і чекає на поточний прохід. */
  async stop(): Promise<void> {
    this.started = false;
    this.stopping = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.running?.catch(() => undefined);
  }

  /** Один прохід (також для тестів). Паралельний виклик отримує вже запущений. */
  runOnce(): Promise<number> {
    this.running ??= this.task(() => this.stopping).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), this.intervalMs);
  }

  private async tick(): Promise<void> {
    try {
      await this.runOnce();
    } catch (err) {
      console.error(`${this.name}: прохід завершився помилкою:`, err);
    }
    if (this.started) this.schedule();
  }
}

/** Обробляє замовлення по одному: збій одного не зупиняє решту. Повертає кількість переходів. */
export async function processDue(
  name: string,
  ids: string[],
  handle: (orderId: string) => Promise<boolean>,
  shouldStop: () => boolean,
): Promise<number> {
  let processed = 0;
  for (const id of ids) {
    if (shouldStop()) break;
    try {
      if (await handle(id)) processed += 1;
    } catch (err) {
      console.error(`${name}: замовлення ${id} не оброблено:`, err);
    }
  }
  return processed;
}
