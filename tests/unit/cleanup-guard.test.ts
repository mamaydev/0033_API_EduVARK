import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindFixtureRequest, closeAfterCleanup, createCleanupGuard } from '../helpers/cleanup-guard';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const options = { timeoutMs: 100, releaseAll: () => undefined };

afterEach(() => {
  vi.useRealTimers();
});

describe('cleanup guard', () => {
  it('rejects a starter during teardown before it creates any work', async () => {
    const guard = createCleanupGuard(options);
    const start = guard.beginFixture();
    await guard.drain();
    const starter = vi.fn(() => Promise.reject(new Error('must not start')));

    expect(() => start(starter)).toThrow(/closed or previous fixture/);
    expect(starter).not.toHaveBeenCalled();
    expect(() => guard.beginFixture()).toThrow(/fixture reuse is blocked/);
  });

  it('rejects a starter from the previous fixture even after setup reopens admission', async () => {
    const guard = createCleanupGuard(options);
    const oldStart = guard.beginFixture();
    const resumeOldTest = deferred();
    const starter = vi.fn(async () => undefined);
    const continuation = resumeOldTest.promise.then(() => oldStart(starter));
    const rejected = expect(continuation).rejects.toThrow(/closed or previous fixture/);

    try {
      await guard.drain();
      guard.beginSetup();
      const start = guard.beginFixture();
      await expect(start(async () => 'new fixture')).resolves.toBe('new fixture');
    } finally {
      resumeOldTest.resolve();
      await rejected;
    }
    expect(starter).not.toHaveBeenCalled();
  });

  it('closes admission before fixture setup', () => {
    const guard = createCleanupGuard(options);
    const oldStart = guard.beginFixture();
    guard.beginSetup();
    const starter = vi.fn(async () => undefined);

    expect(() => oldStart(starter)).toThrow(/closed or previous fixture/);
    expect(starter).not.toHaveBeenCalled();
    expect(() => guard.beginFixture()).toThrow(/fixture reuse is blocked/);
  });

  it('keeps work registered during drain tracked until every operation settles', async () => {
    vi.useFakeTimers();
    const releaseAll = vi.fn();
    const guard = createCleanupGuard({ ...options, releaseAll });
    const start = guard.beginFixture();
    const first = deferred();
    const late = deferred();
    const firstWork = start(() => first.promise);
    const finished = vi.fn();
    const drain = guard.drain().then(finished);
    const lateWork = start(() => late.promise);

    try {
      first.resolve();
      await vi.advanceTimersByTimeAsync(20);
      expect(releaseAll).toHaveBeenCalledOnce();
      expect(finished).not.toHaveBeenCalled();
      expect(() => guard.beginSetup()).toThrow(/still running/);
    } finally {
      first.resolve();
      late.resolve();
      await Promise.all([firstWork, lateWork, drain]);
    }
    expect(finished).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(() => guard.beginSetup()).not.toThrow();
  });

  it('blocks the next reset when a request outlives the fixture deadline', async () => {
    vi.useFakeTimers();
    const gate = deferred();
    const releaseAll = vi.fn(gate.resolve);
    const guard = createCleanupGuard({ ...options, releaseAll });
    const start = guard.beginFixture();
    const response = deferred();
    const first = start(() => gate.promise);
    const request = start(() => response.promise);
    const reset = vi.fn();
    const setupNextFixture = () => {
      guard.beginSetup();
      reset();
    };

    try {
      const drained = expect(guard.drain()).rejects.toThrow(/still running/);
      await vi.advanceTimersByTimeAsync(options.timeoutMs);
      await drained;
      expect(releaseAll).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(() => setupNextFixture()).toThrow(/fixture reuse is blocked/);
      expect(reset).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      response.resolve();
      await Promise.all([first, request]);
    }
    expect(() => guard.beginFixture()).toThrow(/fixture reuse is blocked/);
  });

  it('blocks fixture reuse after an HTTP connection closes while its handler is still running', async () => {
    const guard = createCleanupGuard(options);
    const start = guard.beginFixture();
    const begin = bindFixtureRequest(start, guard.markUnsafe);
    const releaseHandler = deferred();
    const handled = deferred();
    const handlerFinished = vi.fn();
    let handlerStarted = false;
    const app = express();
    app.get('/interrupted', async (_req, res) => {
      handlerStarted = true;
      res.destroy();
      await releaseHandler.promise;
      handlerFinished();
      handled.resolve();
    });

    try {
      await expect(begin(() => request(app).get('/interrupted'))).rejects.toThrow();
      await guard.drain();
      expect(handlerFinished).not.toHaveBeenCalled();
      expect(() => guard.beginSetup()).toThrow(/without a confirmed response/);
    } finally {
      releaseHandler.resolve();
      if (handlerStarted) await handled.promise;
    }
  });

  it('permits fixture reuse after a failed assertion against a complete HTTP response', async () => {
    const guard = createCleanupGuard(options);
    const begin = bindFixtureRequest(guard.beginFixture(), guard.markUnsafe);
    const app = express();
    app.get('/', (_req, res) => {
      res.sendStatus(204);
    });

    await expect(begin(() => request(app).get('/').expect(200))).rejects.toThrow();
    await guard.drain();
    expect(() => guard.beginSetup()).not.toThrow();
  });
});

describe('suite teardown', () => {
  it('bounds pool close after failed drain and preserves the original error', async () => {
    vi.useFakeTimers();
    const drainError = new Error('test work still running');
    const drain = vi.fn(async () => {
      throw drainError;
    });
    const closing = deferred();
    const close = vi.fn(() => closing.promise);

    try {
      const result = expect(closeAfterCleanup(drain, close, 100)).rejects.toBe(drainError);
      await vi.advanceTimersByTimeAsync(100);
      await result;
      expect(close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      closing.resolve();
    }
  });

  it('reports a close deadline when drain succeeds', async () => {
    vi.useFakeTimers();
    const closing = deferred();
    try {
      const result = expect(
        closeAfterCleanup(async () => undefined, () => closing.promise, 100),
      ).rejects.toThrow(/afterAll closeDb exceeded/);
      await vi.advanceTimersByTimeAsync(100);
      await result;
    } finally {
      closing.resolve();
    }
  });
});
