export interface TestClock {
  /** Wall time for event timestamps, starting at initialTimeMs. */
  readonly now: () => number;
  /** Monotonic time for progress metrics, starting at zero. */
  readonly monotonicNow: () => number;
  /** Advance measurements only; does not run application or runtime timers. */
  advance(milliseconds: number): void;
}

export function createTestClock(initialTimeMs = 0): TestClock {
  nonNegativeFinite(initialTimeMs);
  let elapsed = 0;
  let wall = initialTimeMs;
  return {
    now: () => wall,
    monotonicNow: () => elapsed,
    advance(milliseconds) {
      nonNegativeFinite(milliseconds);
      nonNegativeFinite(elapsed + milliseconds);
      nonNegativeFinite(wall + milliseconds);
      elapsed += milliseconds;
      wall += milliseconds;
    },
  };
}

function nonNegativeFinite(value: number): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new RangeError("test clock time must be a non-negative finite number");
}
