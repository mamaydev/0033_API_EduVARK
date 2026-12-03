import type { Response, Test } from 'supertest';

export type StartFixtureWork = <T>(starter: () => PromiseLike<T>) => Promise<T>;
export type StartFixtureRequest = (starter: () => Test) => Promise<Response>;

interface CleanupGuardOptions {
  timeoutMs: number;
  releaseAll: () => void;
  label?: string;
}

export function withDeadline<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' exceeded ' + timeoutMs + 'ms')), timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function bindFixtureRequest(
  start: StartFixtureWork,
  markUnsafe: (reason: string) => void,
): StartFixtureRequest {
  return (starter) => start(() => new Promise<Response>((resolve, reject) => {
    starter().end((error, response) => {
      if (error) {
        // A response assertion can fail after the handler finished. A transport
        // error without a response leaves the server's state unconfirmed.
        if (!response) markUnsafe('HTTP request ended without a confirmed response');
        reject(error);
      } else {
        resolve(response);
      }
    });
  }));
}

/**
 * Attempts to close suite-owned resources even if draining failed. A deadline
 * bounds the wait, while the test runner still owns disposal of the worker.
 */
export async function closeAfterCleanup(
  drain: () => Promise<void>,
  close: () => Promise<void>,
  timeoutMs: number,
): Promise<void> {
  const boundedClose = () =>
    withDeadline(Promise.resolve().then(close), timeoutMs, 'afterAll closeDb');

  try {
    await drain();
  } catch (error) {
    await boundedClose().catch(() => undefined);
    throw error;
  }
  await boundedClose();
}

export function createCleanupGuard(options: CleanupGuardOptions) {
  const pending = new Set<Promise<unknown>>();
  const idleWaiters = new Set<() => void>();
  let activeFixture: symbol | undefined;
  let unsafeReason: string | undefined;

  function unsafeError(reason: string): Error {
    return new Error(
      (options.label ? options.label + ': ' : '') +
        'cleanup did not finish; fixture reuse is blocked: ' + reason,
    );
  }

  function markUnsafe(reason: string): void {
    unsafeReason ??= reason;
    activeFixture = undefined;
  }

  function assertSafeToReset(): void {
    if (unsafeReason !== undefined) throw unsafeError(unsafeReason);
    if (pending.size > 0) throw unsafeError(pending.size + ' operation(s) still running');
  }

  function settle(work: Promise<unknown>): void {
    pending.delete(work);
    if (pending.size === 0) {
      for (const notify of idleWaiters) notify();
      idleWaiters.clear();
    }
  }

  return {
    markUnsafe,

    beginSetup(): void {
      assertSafeToReset();
      activeFixture = undefined;
    },

    beginFixture(): StartFixtureWork {
      assertSafeToReset();
      const fixture = Symbol('fixture');
      activeFixture = fixture;

      // A timed-out test can resume later. Its starter belongs only to this
      // fixture, even after admission has opened for a subsequent test.
      return (starter) => {
        if (activeFixture !== fixture) {
          const reason = 'work belongs to a closed or previous fixture';
          markUnsafe(reason);
          throw unsafeError(reason);
        }
        const work = Promise.resolve(starter());
        pending.add(work);
        void work.then(() => settle(work), () => settle(work));
        return work;
      };
    },

    async drain(timeoutMs = options.timeoutMs): Promise<void> {
      const deadline = performance.now() + timeoutMs;
      try {
        options.releaseAll();
        while (pending.size > 0) {
          const remaining = deadline - performance.now();
          const label = pending.size + ' operation(s) still running after drain';
          if (remaining <= 0) throw new Error(label);

          let notify!: () => void;
          const idle = new Promise<void>((resolve) => {
            notify = resolve;
          });
          idleWaiters.add(notify);
          try {
            await withDeadline(idle, remaining, label);
          } finally {
            idleWaiters.delete(notify);
          }
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        markUnsafe(reason);
        throw unsafeError(unsafeReason ?? reason);
      } finally {
        activeFixture = undefined;
      }
    },
  };
}
