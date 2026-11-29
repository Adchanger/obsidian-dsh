/**
 * Coalesces bursts of calls into one animation frame.
 * Used so streamed model deltas never trigger more than one DOM write per frame.
 */
export function rafThrottle(fn: () => void): () => void {
  let scheduled = false;
  return () => {
    if (scheduled) return;
    scheduled = true;
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16) as unknown as number;
    raf(() => {
      scheduled = false;
      fn();
    });
  };
}

export function debounce<T extends (...args: never[]) => void>(fn: T, waitMs: number): T {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wrapped = (...args: Parameters<T>) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      fn(...args);
    }, waitMs);
  };
  return wrapped as unknown as T;
}

/** Simple leading-edge throttle for non-visual work such as file-system scans. */
export function throttle<T extends (...args: never[]) => void>(fn: T, waitMs: number): T {
  let last = 0;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let lastArgs: Parameters<T> | undefined;

  const wrapped = (...args: Parameters<T>) => {
    lastArgs = args;
    const now = Date.now();
    const remaining = waitMs - (now - last);
    if (remaining <= 0) {
      last = now;
      fn(...args);
      return;
    }
    if (pending !== undefined) return;
    pending = setTimeout(() => {
      pending = undefined;
      last = Date.now();
      if (lastArgs !== undefined) fn(...lastArgs);
    }, remaining);
  };

  return wrapped as unknown as T;
}
