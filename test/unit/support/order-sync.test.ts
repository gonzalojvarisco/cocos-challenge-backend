import { describe, expect, it } from 'vitest';
import { lockQueue, waitUntil, WaitDeadlineError, type Backend } from '../../support/order-sync.js';

/*
 * The synchronization helpers of the order concurrency tests decide which
 * backends wait in a holder's lock queue, and which waits ended at their
 * deadline. A wrong decision makes those tests pass for the wrong reason, so
 * the decisions are proved here on fixed observations (U9-F01).
 */

const HOLDER = 100;

function waiter(pid: number, blockers: number[]): Backend {
  return { pid, state: 'active', waitEventType: 'Lock', query: 'select', blockers };
}

const pids = (backends: readonly Backend[]): number[] => backends.map((backend) => backend.pid);

describe('lockQueue', () => {
  it('a waiter blocked by the holder is in its queue', () => {
    expect(pids(lockQueue([waiter(1, [HOLDER])], HOLDER))).toEqual([1]);
  });

  it('a transitive chain of waiters is in the queue, as PostgreSQL queues a tuple lock', () => {
    // Observed in CS-01: only the first waiter is blocked by the holder itself.
    const backends = [waiter(1, [HOLDER]), waiter(2, [1]), waiter(3, [2]), waiter(4, [3])];
    expect(pids(lockQueue(backends, HOLDER))).toEqual([1, 2, 3, 4]);
  });

  it('a chain joins the queue whatever the order of the observation', () => {
    const backends = [waiter(4, [3]), waiter(3, [2]), waiter(2, [1]), waiter(1, [HOLDER])];
    expect(pids(lockQueue(backends, HOLDER))).toEqual([4, 3, 2, 1]);
  });

  it('a waiter with several blockers, all of them in the queue, is in it', () => {
    const backends = [
      waiter(1, [HOLDER]),
      waiter(2, [1]),
      waiter(3, [1, 2]),
      waiter(4, [HOLDER, 1, 2, 3]),
    ];
    expect(pids(lockQueue(backends, HOLDER))).toEqual([1, 2, 3, 4]);
  });

  it('waiters not connected to the holder are left out', () => {
    const other = 200;
    const backends = [waiter(1, [HOLDER]), waiter(2, [other]), waiter(3, [2])];
    expect(pids(lockQueue(backends, HOLDER))).toEqual([1]);
  });

  it('a cycle of waiters not connected to the holder is left out', () => {
    const backends = [waiter(1, [HOLDER]), waiter(2, [3]), waiter(3, [2])];
    expect(pids(lockQueue(backends, HOLDER))).toEqual([1]);
  });

  it('a cycle that only waiters form is not a queue, even if one of them waits on the holder', () => {
    // A cycle among waiters is a deadlock, which PostgreSQL resolves by aborting one.
    const backends = [waiter(1, [HOLDER, 2]), waiter(2, [1])];
    expect(lockQueue(backends, HOLDER)).toEqual([]);
  });

  it('a waiter with a blocker outside the queue is left out, and so is every waiter behind it', () => {
    const external = 300;
    const backends = [
      waiter(1, [HOLDER]),
      waiter(2, [HOLDER, external]),
      waiter(3, [1, 2]),
      waiter(4, [1]),
    ];
    expect(pids(lockQueue(backends, HOLDER))).toEqual([1, 4]);
  });

  it('with no waiters there is no queue', () => {
    expect(lockQueue([], HOLDER)).toEqual([]);
  });

  it('backends that are not waiting for a lock, and the holder itself, are never in the queue', () => {
    const backends: Backend[] = [
      {
        pid: HOLDER,
        state: 'idle in transaction',
        waitEventType: 'Client',
        query: 'select',
        blockers: [],
      },
      { pid: 1, state: 'active', waitEventType: 'IO', query: 'select', blockers: [HOLDER] },
      { pid: 2, state: 'active', waitEventType: 'Lock', query: 'select', blockers: [] },
      { pid: 3, state: 'idle', waitEventType: null, query: 'select', blockers: [] },
    ];
    expect(lockQueue(backends, HOLDER)).toEqual([]);
  });

  it('only the queue of the holder given is returned', () => {
    const otherHolder = 200;
    const backends = [waiter(1, [HOLDER]), waiter(2, [otherHolder]), waiter(3, [2])];
    expect(pids(lockQueue(backends, otherHolder))).toEqual([2, 3]);
  });
});

describe('waitUntil', () => {
  it('returns the first value its probe gives', async () => {
    let calls = 0;
    await expect(waitUntil(() => (++calls === 3 ? 'seen' : undefined), 'a value')).resolves.toBe(
      'seen',
    );
    expect(calls).toBe(3);
  });

  it('at the deadline, throws a WaitDeadlineError that names the condition', async () => {
    const waited = waitUntil(() => undefined, 'a condition that never holds', 50);
    await expect(waited).rejects.toBeInstanceOf(WaitDeadlineError);
    await expect(waited).rejects.toThrow(
      'waitUntil: a condition that never holds (not observed within 50 ms)',
    );
  });

  it('an error of the probe propagates as it is, at once, and is no deadline', async () => {
    const failure = new Error('the probe failed');
    let calls = 0;
    const waited = waitUntil(
      () => {
        calls += 1;
        throw failure;
      },
      'a condition',
      60_000,
    );
    await expect(waited).rejects.toBe(failure);
    expect(failure).not.toBeInstanceOf(WaitDeadlineError);
    expect(calls).toBe(1);
  });

  it('a rejected asynchronous probe propagates too', async () => {
    const failure = new Error('the query failed');
    await expect(waitUntil(() => Promise.reject(failure), 'a condition', 60_000)).rejects.toBe(
      failure,
    );
  });
});
