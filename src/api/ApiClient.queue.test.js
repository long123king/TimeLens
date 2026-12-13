/**
 * Tests for ApiClient's request queue: priority ordering, drainQueue,
 * and waitForIdle. These exercise the real ApiClient class directly
 * (via the internal _enqueue) instead of a hand-copied reimplementation,
 * so the tests can't silently drift from the shipped queue logic.
 *
 * The dk server backing this app is single-threaded and cannot tolerate
 * an abruptly torn-down connection, so drainQueue() only cancels items
 * that haven't started yet — the active request is left to finish
 * naturally. Callers that need to run a priority request next call
 * drainQueue() then await waitForIdle() before enqueueing it.
 */
import { describe, it, expect } from 'vitest';
import ApiClient from './ApiClient.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ApiClient request queue', () => {
  it('resolves a single enqueued item with its result', async () => {
    const api = new ApiClient();
    const result = await api._enqueue(async () => 'ok', { label: 'test' });
    expect(result).toBe('ok');
  });

  it('runs normal-priority items in FIFO order', async () => {
    const api = new ApiClient();
    const order = [];
    const activeGate = deferred();
    const activeP = api._enqueue(async () => { await activeGate.promise; }, { label: 'active' });

    const bP = api._enqueue(async () => { order.push('b'); }, { label: 'b' });
    const cP = api._enqueue(async () => { order.push('c'); }, { label: 'c' });

    activeGate.resolve();
    await Promise.all([activeP, bP, cP]);
    expect(order).toEqual(['b', 'c']);
  });

  it('lets a high-priority item jump ahead of queued normal items, but not the active one', async () => {
    const api = new ApiClient();
    const order = [];
    const activeGate = deferred();
    const activeP = api._enqueue(async () => { await activeGate.promise; order.push('active'); }, { label: 'active' });

    const normalP = api._enqueue(async () => { order.push('normal'); }, { label: 'normal' });
    const highP = api._enqueue(async () => { order.push('high'); }, { priority: 'high', label: 'high' });

    activeGate.resolve();
    await Promise.all([activeP, normalP, highP]);
    expect(order).toEqual(['active', 'high', 'normal']);
  });

  it('keeps FIFO order among multiple high-priority items, all ahead of normal ones', async () => {
    const api = new ApiClient();
    const order = [];
    const activeGate = deferred();
    const activeP = api._enqueue(async () => { await activeGate.promise; }, { label: 'active' });

    const normalP = api._enqueue(async () => { order.push('normal'); }, { label: 'normal' });
    const high1P = api._enqueue(async () => { order.push('high1'); }, { priority: 'high', label: 'high1' });
    const high2P = api._enqueue(async () => { order.push('high2'); }, { priority: 'high', label: 'high2' });

    activeGate.resolve();
    await Promise.all([activeP, normalP, high1P, high2P]);
    expect(order).toEqual(['high1', 'high2', 'normal']);
  });

  it('drainQueue cancels only queued items and leaves the active one to finish', async () => {
    const api = new ApiClient();
    const activeGate = deferred();
    const activeP = api._enqueue(() => activeGate.promise, { label: 'active' });
    expect(api._queue.length).toBe(0);
    expect(api._processing).toBe(true);

    const queuedP = api._enqueue(async () => 'queued-done', { label: 'queued' });
    expect(api._queue.length).toBe(1);

    api.drainQueue('tab switch');
    expect(api._queue.length).toBe(0);

    await expect(queuedP).rejects.toMatchObject({ code: 'CANCELLED' });

    activeGate.resolve('active-done');
    await expect(activeP).resolves.toBe('active-done');
  });

  it('waitForIdle resolves once the active item finishes and the queue empties', async () => {
    const api = new ApiClient();
    const gate = deferred();
    const p = api._enqueue(() => gate.promise, { label: 'slow' });
    expect(api._processing).toBe(true);

    const idle = api.waitForIdle(1000).then(() => 'idle');
    gate.resolve('done');
    await p;
    await expect(idle).resolves.toBe('idle');
    expect(api._processing).toBe(false);
  });

  it('documented pattern: drainQueue + waitForIdle runs a priority request only after the active one finishes naturally', async () => {
    const api = new ApiClient();
    const order = [];
    const activeGate = deferred();
    const activeP = api._enqueue(async () => { await activeGate.promise; order.push('active'); }, { label: 'active' });
    const staleP = api._enqueue(async () => { order.push('stale'); }, { label: 'stale' }).catch(() => 'cancelled');

    api.drainQueue('priority op incoming');
    const idlePromise = api.waitForIdle(1000);
    activeGate.resolve();
    await idlePromise;
    await activeP;

    await api._enqueue(async () => { order.push('priority'); }, { priority: 'high', label: 'priority' });

    expect(order).toEqual(['active', 'priority']);
    await expect(staleP).resolves.toBe('cancelled');
  });

  it('recovers and keeps processing after an item throws', async () => {
    const api = new ApiClient();
    const failing = api._enqueue(async () => { throw new Error('boom'); }, { label: 'fail' });
    const next = api._enqueue(async () => 'next-ok', { label: 'next' });
    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe('next-ok');
  });

  it('survives rapid drain/enqueue cycles without getting stuck', async () => {
    const api = new ApiClient();
    for (let round = 0; round < 25; round++) {
      api._enqueue(async () => {}, { label: `bg-${round}` }).catch(() => {});
      api.drainQueue(`round-${round}`);
      const result = await api._enqueue(async () => 'priority-ok', { priority: 'high', label: `pri-${round}` });
      expect(result).toBe('priority-ok');
    }
    await api.waitForIdle(1000);
    expect(api._processing).toBe(false);
    expect(api._queue.length).toBe(0);
  });
});
