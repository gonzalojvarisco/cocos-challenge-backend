import { describe, expect, it } from 'vitest';
import { SystemClock } from '../../../../src/infrastructure/clock/system-clock.js';

describe('SystemClock', () => {
  it("returns the host's current time, as a new Date on every call", () => {
    const clock = new SystemClock();
    const before = Date.now();

    const first = clock.now();
    const second = clock.now();

    expect(first).toBeInstanceOf(Date);
    expect(first.getTime()).toBeGreaterThanOrEqual(before);
    expect(second.getTime()).toBeLessThanOrEqual(Date.now());
    expect(second).not.toBe(first);
  });
});
