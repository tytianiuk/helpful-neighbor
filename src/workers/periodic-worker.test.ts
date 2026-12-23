import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PeriodicWorker, processDue } from './periodic-worker.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('PeriodicWorker', () => {
  it('запускається з інтервалом; після stop() не лишає таймерів', async () => {
    const task = vi.fn(async () => 0);
    const worker = new PeriodicWorker('test', 1000, task);
    expect(vi.getTimerCount()).toBe(0);

    worker.start();
    worker.start();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(task).toHaveBeenCalledTimes(3);

    await worker.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(task).toHaveBeenCalledTimes(3);
  });

  it('проходи не накладаються; stop() чекає на поточний і сигналізує про зупинку', async () => {
    let release!: () => void;
    let shouldStop!: () => boolean;
    const task = vi.fn((stop: () => boolean) => {
      shouldStop = stop;
      return new Promise<number>((resolve) => {
        release = () => resolve(1);
      });
    });
    const worker = new PeriodicWorker('test', 1000, task);
    worker.start();

    await vi.advanceTimersByTimeAsync(10_000);
    const manual = worker.runOnce();
    expect(task).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = worker.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    expect(shouldStop()).toBe(true);

    release();
    await stopping;
    expect(await manual).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('помилка проходу не зупиняє воркер', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const task = vi.fn(async () => Promise.reject(new Error('db down')));
    const worker = new PeriodicWorker('test', 1000, task);
    worker.start();

    await vi.advanceTimersByTimeAsync(2000);
    expect(task).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalled();
    await worker.stop();
  });
});

describe('processDue', () => {
  it('збій одного замовлення не зупиняє решту', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const handle = vi.fn(async (id: string) => {
      if (id === 'b') throw new Error('boom');
      return id !== 'c';
    });

    expect(await processDue('test', ['a', 'b', 'c', 'd'], handle, () => false)).toBe(2);
    expect(handle).toHaveBeenCalledTimes(4);
  });

  it('під час зупинки пакет переривається', async () => {
    const handle = vi.fn(async () => true);
    expect(await processDue('test', ['a', 'b'], handle, () => true)).toBe(0);
    expect(handle).not.toHaveBeenCalled();
  });
});
