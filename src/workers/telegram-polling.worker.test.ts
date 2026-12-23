/** Unit: long polling з фейковим getUpdates — offset, повтори, зупинка. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramHttpError, type RawTelegramUpdate } from '../modules/users/telegram-bot.client.js';
import { TelegramPollingWorker } from './telegram-polling.worker.js';

type Batch = RawTelegramUpdate[] | Error;

/** Віддає заготовлені відповіді, далі «висить», як справжній long poll, до abort. */
function fakeSource(...batches: Batch[]) {
  const offsets: number[] = [];
  const getUpdates = vi.fn((offset: number, signal: AbortSignal) => {
    offsets.push(offset);
    const next = batches.shift();
    if (next instanceof Error) return Promise.reject(next);
    if (next) return Promise.resolve(next);
    return new Promise<RawTelegramUpdate[]>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
  return { getUpdates, offsets };
}

let worker: TelegramPollingWorker;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  await worker.stop();
  vi.restoreAllMocks();
});

describe('TelegramPollingWorker', () => {
  it('передає оновлення обробнику по черзі й зсуває offset', async () => {
    const source = fakeSource([{ update_id: 10 }, { update_id: 11 }], [{ update_id: 12 }]);
    const handle = vi.fn().mockResolvedValue('IGNORED');
    worker = new TelegramPollingWorker(source, handle, 1);
    worker.start();

    await vi.waitFor(() => expect(source.offsets).toEqual([0, 12, 13]));
    expect(handle.mock.calls.map(([u]) => u.update_id)).toEqual([10, 11, 12]);
  });

  it('збій обробника не зсуває offset: оновлення повторюється', async () => {
    const source = fakeSource([{ update_id: 7 }], [{ update_id: 7 }]);
    const handle = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue('VERIFIED');
    worker = new TelegramPollingWorker(source, handle, 1);
    worker.start();

    await vi.waitFor(() => expect(source.offsets).toEqual([0, 0, 8]));
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it('після 5 невдалих спроб оновлення пропускається', async () => {
    const source = fakeSource(...Array.from({ length: 5 }, () => [{ update_id: 3 }]));
    const handle = vi.fn().mockRejectedValue(new Error('poison'));
    worker = new TelegramPollingWorker(source, handle, 1);
    worker.start();

    await vi.waitFor(() => expect(source.offsets).toEqual([0, 0, 0, 0, 0, 4]));
    expect(handle).toHaveBeenCalledTimes(5);
  });

  it('помилка getUpdates → пауза й повтор; 409 пояснюється в лозі', async () => {
    const source = fakeSource(new TelegramHttpError('getUpdates', 409), [{ update_id: 1 }]);
    const handle = vi.fn().mockResolvedValue('IGNORED');
    worker = new TelegramPollingWorker(source, handle, 1);
    worker.start();

    await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1));
    expect(log.mock.calls[0]![0]).toContain('deleteWebhook');
  });

  it('stop() перериває long poll', async () => {
    const source = fakeSource();
    worker = new TelegramPollingWorker(source, vi.fn(), 1);
    worker.start();
    await vi.waitFor(() => expect(source.getUpdates).toHaveBeenCalledTimes(1));

    await worker.stop();

    expect(source.getUpdates.mock.calls[0]![1].aborted).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it('stop() дочікується поточного обробника й не бере наступне оновлення', async () => {
    let release!: () => void;
    const handle = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    worker = new TelegramPollingWorker(fakeSource([{ update_id: 1 }, { update_id: 2 }]), handle, 1);
    worker.start();
    await vi.waitFor(() => expect(handle).toHaveBeenCalled());

    let stopped = false;
    const stopping = worker.stop().then(() => (stopped = true));
    await Promise.resolve();
    expect(stopped).toBe(false);

    release();
    await stopping;
    expect(handle).toHaveBeenCalledTimes(1);
  });
});
