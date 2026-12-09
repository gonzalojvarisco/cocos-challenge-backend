/** How a promise settled, or that it had not settled yet. */
export type Settlement<T> =
  | { readonly status: 'fulfilled'; readonly value: T }
  | { readonly status: 'rejected'; readonly reason: unknown }
  | { readonly status: 'pending' };

/**
 * How `promise` settled within `ms`, or `pending`. It never rejects and always
 * clears its timer, so a test can release what it holds before asserting. A
 * pending promise keeps running: the caller settles it by releasing what it waits
 * for, and its later rejection is handled here, never unhandled.
 */
export async function settlementWithin<T>(promise: Promise<T>, ms: number): Promise<Settlement<T>> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<Settlement<T>>((resolve) => {
    timer = setTimeout(() => resolve({ status: 'pending' }), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        (value): Settlement<T> => ({ status: 'fulfilled', value }),
        (reason: unknown): Settlement<T> => ({ status: 'rejected', reason }),
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A promise with its resolver, to pause and release work from a test. */
export function deferred(): { readonly promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
