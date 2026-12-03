import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import type { PoolClient } from 'pg';
import { getPool } from '../../src/db/client';
import { parseDurationMs } from '../../src/lib/duration';
import { hashToken } from '../../src/lib/tokens';
import { errorHandler } from '../../src/middleware/error-handler';
import { authenticate, requireVark } from '../../src/middleware/auth';
import { resetLoginThrottle } from '../../src/lib/login-throttle';
import { resetPasswordChangeThrottle } from '../../src/lib/password-change-throttle';
import {
  bindFixtureRequest,
  closeAfterCleanup,
  createCleanupGuard,
  type StartFixtureRequest,
  type StartFixtureWork,
  withDeadline,
} from '../helpers/cleanup-guard';
import {
  activeSessionCount,
  closeDb,
  createAdmin,
  createClass,
  createUser,
  resetDb,
  TEST_ADMIN_LOGIN_ID,
  TEST_ADMIN_PASSWORD,
} from '../helpers/db';

// ---------------------------------------------------------------------------
// Deterministic interleaving gates.
//
// The gates pause the *real* auth flow after a specific internal step (real
// Argon2 verification finished; a repository write reached the boundary; an
// audit insert is about to run) and expose exactly where the request is.
// Contention tests additionally prove the waiter relationship through
// pg_blocking_pids against the backend PID of the transaction that holds the
// lock, rather than relying on a generic SQL pattern or on a gate that pauses
// before the blocking query. The gated wrapper always forwards to the real
// implementation.
// ---------------------------------------------------------------------------
const stages = vi.hoisted(() => {
  type Gate = {
    reached: Promise<void>;
    reachedResolve: () => void;
    releasePromise: Promise<void>;
    release: () => void;
    released: boolean;
    claimed: boolean;
  };

  const gates = new Map<string, Gate>();
  const backendPids = new Map<string, number>();

  function releaseAll(): void {
    for (const gate of gates.values()) {
      gate.released = true;
      gate.release();
    }
  }

  return {
    arm(name: string): Gate {
      const gate: Gate = {
        reached: Promise.resolve(),
        reachedResolve: () => undefined,
        releasePromise: Promise.resolve(),
        release: () => undefined,
        released: false,
        claimed: false,
      };
      gate.reached = new Promise<void>((resolve) => {
        gate.reachedResolve = resolve;
      });
      gate.releasePromise = new Promise<void>((resolve) => {
        gate.release = () => {
          gate.released = true;
          resolve();
        };
      });
      gates.set(name, gate);
      return gate;
    },
    async pause(name: string): Promise<void> {
      const gate = gates.get(name);
      if (!gate) return;
      // Only the first flow pauses on a gate. Any other request that arrives
      // while it is held passes through, so the winner/loser ordering in the
      // test is exactly the order in which the requests are started.
      if (gate.claimed) return;
      gate.claimed = true;
      gate.reachedResolve();
      // A release that happens before the flow reaches the gate must not
      // leave the request parked forever (success path, failed assertion, or
      // test timeout).
      await gate.releasePromise;
      if (gates.get(name) === gate) gates.delete(name);
    },
    releaseAll,
    recordPid(name: string, pid: number): void {
      backendPids.set(name, pid);
    },
    pidFor(name: string): number | undefined {
      return backendPids.get(name);
    },
    disarm(): void {
      releaseAll();
      gates.clear();
      backendPids.clear();
    },
  };
});

vi.mock('../../src/lib/password', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/password')>();
  return {
    ...actual,
    verifyPassword: async (passwordHash: string, password: string) => {
      const valid = await actual.verifyPassword(passwordHash, password);
      await stages.pause('verify');
      return valid;
    },
  };
});

vi.mock('../../src/modules/auth/auth.repository', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/modules/auth/auth.repository')>();
  return {
    ...actual,
    // Pauses before the session row is locked, so a competing request can
    // finish (or logout) first while this one has not read any state yet.
    findSessionByRefreshHashForUpdate: async (
      ...args: Parameters<typeof actual.findSessionByRefreshHashForUpdate>
    ) => {
      await stages.pause('refreshBeforeLock');
      const row = await actual.findSessionByRefreshHashForUpdate(...args);
      // Pauses while this transaction already holds the session row lock,
      // which lets a second request demonstrably wait on the real lock. The
      // backend PID is recorded from the same client so the test can assert
      // the waiter is blocked by this transaction, not by some other one.
      const pid = await args[0].query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      stages.recordPid('refreshAfterLock', pid.rows[0]!.pid);
      await stages.pause('refreshAfterLock');
      return row;
    },
  };
});

vi.mock('../../src/lib/audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/audit')>();
  return {
    ...actual,
    writeAudit: async (
      client: Parameters<typeof actual.writeAudit>[0],
      input: Parameters<typeof actual.writeAudit>[1],
    ) => {
      // The audit insert runs inside the transaction that already holds the
      // lock(s) under test. Record that transaction's backend PID before
      // pausing so the competing request's waiter can be matched against it.
      const pid = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      stages.recordPid(input.action, pid.rows[0]!.pid);
      await stages.pause('audit:' + input.action);
      return actual.writeAudit(client, input);
    },
  };
});

const app = createApp();

const gateApp = express();
gateApp.get('/protected', authenticate, requireVark, (_req, res) => {
  res.status(200).json({ data: { ok: true } });
});
gateApp.use(errorHandler);

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

function login(loginId: string, password: string) {
  return request(app).post('/api/v1/auth/login').send({ loginId, password });
}

async function loginOk(begin: StartFixtureRequest, loginId: string, password: string) {
  const response = await begin(() => login(loginId, password).expect(200));
  return response.body.data as {
    accessToken: string;
    refreshToken: string;
    user: { id: string; role: string; mustChangePassword: boolean };
    varkRequired: boolean;
    activeVark: string | null;
  };
}

function bearer(token: string): string {
  return 'Bearer ' + token;
}

const CLEANUP_TIMEOUT_MS = 10_000;
const HOOK_TIMEOUT_MS = 15_000;

const cleanup = createCleanupGuard({
  timeoutMs: CLEANUP_TIMEOUT_MS,
  releaseAll: () => stages.releaseAll(),
  label: 'auth integration',
});

let startFixtureWork: StartFixtureWork;

function authTest(
  name: string,
  run: (begin: StartFixtureRequest) => Promise<void>,
  timeout?: number,
): void {
  it(name, () => {
    const start = startFixtureWork;
    const begin = bindFixtureRequest(start, cleanup.markUnsafe);

    // Vitest may time out while the callback still has a continuation or
    // awaits a fixture query. Drain the test body as well as its HTTP work.
    return start(() => run(begin));
  }, timeout);
}

describeDb('auth integration', () => {
  beforeEach(async () => {
    // Never reset a fixture while a previously started request/transaction
    // could still be running against the same database. Admission stays
    // closed through resetDb()/setup so no request can race the new fixture.
    cleanup.beginSetup();
    stages.disarm();
    try {
      await withDeadline(
        (async () => {
          await resetDb();
          await createClass();
        })(),
        CLEANUP_TIMEOUT_MS,
        'fixture setup',
      );
    } catch (error) {
      cleanup.markUnsafe('fixture setup did not complete');
      throw error;
    }
    resetLoginThrottle();
    resetPasswordChangeThrottle();
    startFixtureWork = cleanup.beginFixture();
  }, HOOK_TIMEOUT_MS);

  async function finishFixture(timeoutMs: number): Promise<void> {
    // Release any gate that a failure left closed and wait for every request
    // that was already started. A drain failure fails this test and prevents
    // the next fixture reset. The DB check also
    // covers a client that closed while its server transaction kept running.
    try {
      await cleanup.drain(timeoutMs);
      await waitForQuiescentDatabase();
    } catch (error) {
      cleanup.markUnsafe(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      stages.disarm();
    }
  }

  afterEach(() => finishFixture(CLEANUP_TIMEOUT_MS), HOOK_TIMEOUT_MS);

  afterAll(
    () => closeAfterCleanup(() => finishFixture(5_000), closeDb, 2_000),
    HOOK_TIMEOUT_MS,
  );

  authTest('logs in an active student and creates one session', async (begin) => {
    const userId = await createUser({
      loginId: '2025000001',
      password: 'StudentPass123',
      role: 'STUDENT',
    });

    const data = await loginOk(begin, '2025000001', 'StudentPass123');

    expect(data.varkRequired).toBe(true);
    expect(data.activeVark).toBeNull();
    expect(data.user.role).toBe('STUDENT');
    expect(await activeSessionCount(userId)).toBe(1);
  });

  authTest('rejects invalid credentials and inactive accounts', async (begin) => {
    await createUser({
      loginId: '1990010010',
      password: 'InactivePass123',
      role: 'STUDENT',
      status: 'INACTIVE',
    });

    await begin(() => login('9999999999', 'WhateverPass123').expect(401));
    const inactive = await begin(() => login('1990010010', 'InactivePass123').expect(403));
    expect(inactive.body.error.code).toBe('ACCOUNT_INACTIVE');
  });

  authTest('rejects a non-academic identifier for non-admin accounts', async (begin) => {
    await createUser({
      loginId: 'legacy1',
      password: 'StudentPass123',
      role: 'STUDENT',
    });

    const response = await begin(() => login('legacy1', 'StudentPass123').expect(401));
    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  authTest('supports staff login/logout and revokes staff sessions', async (begin) => {
    await createUser({
      loginId: '1990010001',
      password: 'LecturerPass123',
      role: 'LECTURER',
    });
    await createAdmin();

    const lecturer = await loginOk(begin, '1990010001', 'LecturerPass123');
    const admin = await loginOk(begin, TEST_ADMIN_LOGIN_ID, TEST_ADMIN_PASSWORD);
    expect(lecturer.varkRequired).toBe(false);
    expect(admin.varkRequired).toBe(false);

    await begin(() =>
      request(app)
        .post('/api/v1/auth/logout')
        .set('Authorization', bearer(lecturer.accessToken))
        .expect(204),
    );
    await begin(() =>
      request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(lecturer.accessToken))
        .expect(401),
    );

    const lecturerAgain = await loginOk(begin, '1990010001', 'LecturerPass123');
    await begin(() =>
      request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(lecturer.accessToken))
        .expect(401),
    );
    await begin(() =>
      request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(lecturerAgain.accessToken))
        .expect(200),
    );

    await begin(() =>
      request(app)
        .post('/api/v1/auth/logout')
        .set('Authorization', bearer(admin.accessToken))
        .expect(204),
    );
    await begin(() =>
      request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(admin.accessToken))
        .expect(401),
    );
  });

  authTest('revokes the previous session when a new login succeeds', async (begin) => {
    await createUser({
      loginId: '2025000002',
      password: 'StudentPass123',
      role: 'STUDENT',
    });

    const first = await loginOk(begin, '2025000002', 'StudentPass123');
    const second = await loginOk(begin, '2025000002', 'StudentPass123');

    await begin(() =>
      request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(first.accessToken))
        .expect(401),
    );

    await begin(() =>
      request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(second.accessToken))
        .expect(200),
    );
  });

  authTest('rotates refresh tokens and rejects the old refresh token', async (begin) => {
    await createUser({
      loginId: '2025000003',
      password: 'StudentPass123',
      role: 'STUDENT',
    });

    const first = await loginOk(begin, '2025000003', 'StudentPass123');
    const refreshed = await begin(() =>
      request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: first.refreshToken })
        .expect(200),
    );

    expect(refreshed.body.data.refreshToken).not.toBe(first.refreshToken);

    await begin(() =>
      request(app)
        .post('/api/v1/auth/refresh')
        .send({ refreshToken: first.refreshToken })
        .expect(401),
    );

    await begin(() =>
      request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(refreshed.body.data.accessToken))
        .expect(200),
    );
  });

  authTest('logs out and invalidates the current session', async (begin) => {
    await createUser({
      loginId: '2025000004',
      password: 'StudentPass123',
      role: 'STUDENT',
    });

    const data = await loginOk(begin, '2025000004', 'StudentPass123');

    await begin(() =>
      request(app)
        .post('/api/v1/auth/logout')
        .set('Authorization', bearer(data.accessToken))
        .expect(204),
    );

    await begin(() =>
      request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(data.accessToken))
        .expect(401),
    );
  });

  authTest(
    'stores VARK on the account, allows a later change, and skips the gate on the next login',
    async (begin) => {
      await createUser({
        loginId: '2025000005',
        password: 'StudentPass123',
        role: 'STUDENT',
      });

      const firstLogin = await loginOk(begin, '2025000005', 'StudentPass123');
      expect(firstLogin.varkRequired).toBe(true);
      expect(firstLogin.activeVark).toBeNull();

      const selected = await begin(() =>
        request(app)
          .post('/api/v1/auth/vark')
          .set('Authorization', bearer(firstLogin.accessToken))
          .send({ vark: 'VISUAL' })
          .expect(200),
      );
      expect(selected.body.data).toEqual({ activeVark: 'VISUAL', locked: false });

      // The Account tab uses the same endpoint to change the preference.
      const changed = await begin(() =>
        request(app)
          .post('/api/v1/auth/vark')
          .set('Authorization', bearer(firstLogin.accessToken))
          .send({ vark: 'AURAL' })
          .expect(200),
      );
      expect(changed.body.data).toEqual({ activeVark: 'AURAL', locked: false });

      const me = await begin(() =>
        request(app)
          .get('/api/v1/auth/me')
          .set('Authorization', bearer(firstLogin.accessToken))
          .expect(200),
      );
      expect(me.body.data.activeVark).toBe('AURAL');

      // A later login reads the account preference instead of asking again.
      await begin(() =>
        request(app)
          .post('/api/v1/auth/logout')
          .set('Authorization', bearer(firstLogin.accessToken))
          .expect(204),
      );
      const nextLogin = await loginOk(begin, '2025000005', 'StudentPass123');
      expect(nextLogin.varkRequired).toBe(false);
      expect(nextLogin.activeVark).toBe('AURAL');
      expect(nextLogin.user).toMatchObject({ role: 'STUDENT' });

      const audit = await getPool().query<{ action: string; metadata: unknown }>(
        `
          SELECT action, metadata
          FROM audit_logs
          WHERE action IN ('VARK_SELECTED', 'VARK_UPDATED')
          ORDER BY created_at, id
        `,
      );
      expect(audit.rows.map((row) => row.action)).toEqual([
        'VARK_SELECTED',
        'VARK_UPDATED',
      ]);
      expect(audit.rows[1]!.metadata).toMatchObject({
        previousVark: 'VISUAL',
        vark: 'AURAL',
      });
    },
  );

  authTest('keeps the account VARK when the same choice is submitted again', async (begin) => {
    await createUser({
      loginId: '2025000030',
      password: 'StudentPass123',
      role: 'STUDENT',
    });

    const session = await loginOk(begin, '2025000030', 'StudentPass123');
    await begin(() =>
      request(app)
        .post('/api/v1/auth/vark')
        .set('Authorization', bearer(session.accessToken))
        .send({ vark: 'READ_WRITE' })
        .expect(200),
    );
    await begin(() =>
      request(app)
        .post('/api/v1/auth/vark')
        .set('Authorization', bearer(session.accessToken))
        .send({ vark: 'READ_WRITE' })
        .expect(200),
    );

    const me = await begin(() =>
      request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(session.accessToken))
        .expect(200),
    );
    expect(me.body.data.activeVark).toBe('READ_WRITE');

    // Re-submitting the current value is idempotent and does not add an
    // update audit entry.
    const audit = await getPool().query<{ count: string }>(
      "SELECT count(*)::text AS count FROM audit_logs WHERE action = 'VARK_UPDATED'",
    );
    expect(Number(audit.rows[0]!.count)).toBe(0);
  });

  authTest('rejects VARK selection for staff', async (begin) => {
    await createAdmin();

    const data = await loginOk(begin, TEST_ADMIN_LOGIN_ID, TEST_ADMIN_PASSWORD);

    const response = await begin(() =>
      request(app)
        .post('/api/v1/auth/vark')
        .set('Authorization', bearer(data.accessToken))
        .send({ vark: 'VISUAL' })
        .expect(403),
    );
    expect(response.body.error.code).toBe('FORBIDDEN');
  });

  authTest('blocks academic endpoints until VARK is selected', async (begin) => {
    await createUser({
      loginId: '2025000006',
      password: 'StudentPass123',
      role: 'STUDENT',
    });

    const data = await loginOk(begin, '2025000006', 'StudentPass123');

    const blocked = await begin(() =>
      request(gateApp)
        .get('/protected')
        .set('Authorization', bearer(data.accessToken))
        .expect(428),
    );
    expect(blocked.body.error.code).toBe('VARK_REQUIRED');

    await begin(() =>
      request(app)
        .post('/api/v1/auth/vark')
        .set('Authorization', bearer(data.accessToken))
        .send({ vark: 'READ_WRITE' })
        .expect(200),
    );

    await begin(() =>
      request(gateApp)
        .get('/protected')
        .set('Authorization', bearer(data.accessToken))
        .expect(200),
    );
  });

  authTest('blocks VARK selection until the temporary password is changed', async (begin) => {
    await createUser({
      loginId: '2025000007',
      password: 'StudentPass123',
      role: 'STUDENT',
      mustChangePassword: true,
    });

    const data = await loginOk(begin, '2025000007', 'StudentPass123');

    const response = await begin(() =>
      request(app)
        .post('/api/v1/auth/vark')
        .set('Authorization', bearer(data.accessToken))
        .send({ vark: 'VISUAL' })
        .expect(403),
    );
    expect(response.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    await begin(() =>
      request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(data.accessToken))
        .expect(200),
    );
  });

  authTest('accepts a 6-character password but rejects reusing the current password', async (begin) => {
    await createUser({
      loginId: '2025000006',
      password: 'abc123',
      role: 'STUDENT',
    });

    const first = await loginOk(begin, '2025000006', 'abc123');
    await begin(() =>
      request(app)
        .post('/api/v1/auth/change-password')
        .set('Authorization', bearer(first.accessToken))
        .send({
          currentPassword: 'abc123',
          newPassword: 'xyz789',
          confirmPassword: 'xyz789',
        })
        .expect(204),
    );

    const second = await loginOk(begin, '2025000006', 'xyz789');
    const reused = await begin(() =>
      request(app)
        .post('/api/v1/auth/change-password')
        .set('Authorization', bearer(second.accessToken))
        .send({
          currentPassword: 'xyz789',
          newPassword: 'xyz789',
          confirmPassword: 'xyz789',
        })
        .expect(422),
    );
    expect(reused.body.error.code).toBe('PASSWORD_REUSED');

    await loginOk(begin, '2025000006', 'xyz789');
  });

  authTest('rejects mismatched confirmation and throttles repeated wrong passwords', async (begin) => {
    resetPasswordChangeThrottle();
    await createUser({
      loginId: '2025000009',
      password: 'StudentPass123',
      role: 'STUDENT',
    });
    const session = await loginOk(begin, '2025000009', 'StudentPass123');

    const mismatch = await begin(() =>
      request(app)
        .post('/api/v1/auth/change-password')
        .set('Authorization', bearer(session.accessToken))
        .send({
          currentPassword: 'StudentPass123',
          newPassword: 'StudentPass456',
          confirmPassword: 'StudentPass789',
        })
        .expect(422),
    );
    expect(mismatch.body.error.code).toBe('VALIDATION_ERROR');

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await begin(() =>
        request(app)
          .post('/api/v1/auth/change-password')
          .set('Authorization', bearer(session.accessToken))
          .send({
            currentPassword: 'WrongPass123',
            newPassword: 'StudentPass456',
            confirmPassword: 'StudentPass456',
          })
          .expect(422),
      );
      expect(wrong.body.error.code).toBe('INVALID_PASSWORD');
    }

    const throttled = await begin(() =>
      request(app)
        .post('/api/v1/auth/change-password')
        .set('Authorization', bearer(session.accessToken))
        .send({
          currentPassword: 'StudentPass123',
          newPassword: 'StudentPass456',
          confirmPassword: 'StudentPass456',
        })
        .expect(429),
    );
    expect(throttled.body.error.code).toBe('TOO_MANY_ATTEMPTS');
  });

  authTest('changes password, revokes sessions, and accepts only the new password', async (begin) => {
    await createUser({
      loginId: '2025000008',
      password: 'StudentPass123',
      role: 'STUDENT',
    });

    const data = await loginOk(begin, '2025000008', 'StudentPass123');

    await begin(() =>
      request(app)
        .post('/api/v1/auth/change-password')
        .set('Authorization', bearer(data.accessToken))
        .send({
          currentPassword: 'StudentPass123',
          newPassword: 'StudentPass456',
          confirmPassword: 'StudentPass456',
        })
        .expect(204),
    );

    await begin(() =>
      request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', bearer(data.accessToken))
        .expect(401),
    );

    await begin(() => login('2025000008', 'StudentPass123').expect(401));
    await begin(() => login('2025000008', 'StudentPass456').expect(200));
  });

  const LONG = 30_000;

  async function adminToken(begin: StartFixtureRequest): Promise<string> {
    await createAdmin();
    const admin = await loginOk(begin, TEST_ADMIN_LOGIN_ID, TEST_ADMIN_PASSWORD);
    return admin.accessToken;
  }

  function refreshRequest(refreshToken: string) {
    return request(app).post('/api/v1/auth/refresh').send({ refreshToken });
  }

  function resetPassword(token: string, userId: string, temporaryPassword: string) {
    return request(app)
      .post('/api/v1/admin/users/' + userId + '/reset-password')
      .set('Authorization', bearer(token))
      .send({ temporaryPassword });
  }

  function patchUser(token: string, userId: string, body: Record<string, unknown>) {
    return request(app)
      .patch('/api/v1/admin/users/' + userId)
      .set('Authorization', bearer(token))
      .send(body);
  }

  async function auditCount(action: string): Promise<number> {
    const result = await getPool().query<{ count: string }>(
      'SELECT count(*)::text AS count FROM audit_logs WHERE action = $1',
      [action],
    );
    return Number(result.rows[0]?.count ?? '0');
  }

  async function sessionRow(userId: string) {
    const result = await getPool().query<{
      id: string;
      refresh_token_hash: string;
      expires_at: Date;
      last_seen_at: Date;
      is_active: boolean;
      revoked_at: Date | null;
    }>(
      `
        SELECT id, refresh_token_hash, expires_at, last_seen_at, is_active, revoked_at
        FROM auth_sessions
        WHERE user_id = $1 AND is_active = true
      `,
      [userId],
    );
    return result.rows[0] ?? null;
  }

  async function anySessionRow(sessionId: string) {
    const result = await getPool().query<{
      refresh_token_hash: string;
      expires_at: Date;
      last_seen_at: Date;
      is_active: boolean;
      revoked_at: Date | null;
    }>(
      `
        SELECT refresh_token_hash, expires_at, last_seen_at, is_active, revoked_at
        FROM auth_sessions
        WHERE id = $1
      `,
      [sessionId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Holds a real `FOR UPDATE` lock on the session row without changing its
   * contents, so a refresh request can be proven to wait on the actual
   * PostgreSQL row lock. The caller must commit/rollback and release.
   */
  async function holdSessionRowLock(
    userId: string,
  ): Promise<{ fixture: PoolClient; pid: number; sessionId: string }> {
    const fixture = await getPool().connect();
    try {
      await fixture.query('BEGIN');
      const pidRow = await fixture.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      const locked = await fixture.query<{ id: string }>(
        'SELECT id FROM auth_sessions WHERE user_id = $1 AND is_active = true FOR UPDATE',
        [userId],
      );
      const session = locked.rows[0];
      if (!session) throw new Error('no active session row to lock');
      return { fixture, pid: pidRow.rows[0]!.pid, sessionId: session.id };
    } catch (error) {
      await fixture.query('ROLLBACK').catch(() => undefined);
      fixture.release();
      throw error;
    }
  }

  async function databaseNow(source: PoolClient | ReturnType<typeof getPool>): Promise<Date> {
    const result = await source.query<{ now: Date }>(
      'SELECT clock_timestamp() AS now',
    );
    return result.rows[0]!.now;
  }

  /**
   * Waits for a PostgreSQL backend that is blocked by `blockerPid` and runs a
   * query matching `fragment`. Returns the waiter PID plus the database clock
   * sampled in the same statement that observed the blocker relationship.
   */
  async function waitForBlockedBy(
    blockerPid: number,
    fragment: string,
  ): Promise<{ waiterPid: number; observedAt: Date }> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const waiting = await getPool().query<{
        pid: number;
        blockers: number[];
        observed_at: Date;
      }>(
        `
          SELECT pid, pg_blocking_pids(pid) AS blockers, clock_timestamp() AS observed_at
          FROM pg_stat_activity
          WHERE state = 'active'
            AND wait_event_type = 'Lock'
            AND query ILIKE $1
        `,
        [fragment],
      );
      const match = waiting.rows.find((row) => row.blockers.includes(blockerPid));
      if (match) {
        return { waiterPid: match.pid, observedAt: match.observed_at };
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(
      'no backend blocked by pid ' + blockerPid + ' matched query ' + fragment,
    );
  }

  /**
   * Fixture-scoped variant for the Admin reset regression. It only considers
   * client backends in this test database, so an unrelated lock elsewhere
   * cannot satisfy the observation.
   */
  async function waitForBlockedByInFixture(
    blockerPid: number,
    fragment: string,
  ): Promise<{ waiterPid: number; observedAt: Date }> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const waiting = await getPool().query<{
        pid: number;
        blockers: number[];
        observed_at: Date;
      }>(
        `
          SELECT pid, pg_blocking_pids(pid) AS blockers, clock_timestamp() AS observed_at
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND backend_type = 'client backend'
            AND pid <> pg_backend_pid()
            AND state = 'active'
            AND wait_event_type = 'Lock'
            AND query ILIKE $1
        `,
        [fragment],
      );
      const match = waiting.rows.find((row) => row.blockers.includes(blockerPid));
      if (match) {
        return { waiterPid: match.pid, observedAt: match.observed_at };
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(
      'no backend blocked by pid ' + blockerPid + ' matched query ' + fragment,
    );
  }

  async function waitForLockWaiter(
    blockerPid: number,
  ): Promise<{ waiterPid: number; observedAt: Date }> {
    return waitForBlockedBy(blockerPid, '%auth_sessions%');
  }

  /**
   * A closed/aborted HTTP client is not proof that the server finished its
   * transaction. Wait (bounded) until no other application backend is active
   * or inside a transaction, and let the caller mark the fixture unsafe if the
   * database is still busy.
   */
  async function waitForQuiescentDatabase(timeoutMs = 2_000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      const remaining = deadline - performance.now();
      const busy = await withDeadline(
        getPool().query<{ count: number }>(
          `
            SELECT count(*)::int AS count
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid()
              AND backend_type = 'client backend'
              AND state IN ('active', 'idle in transaction', 'idle in transaction (aborted)')
          `,
        ),
        remaining,
        'quiescence query',
      );
      if (busy.rows[0]!.count === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('server-side transaction was still running after HTTP work settled');
  }

  async function waitUntilDatabaseClock(target: Date, fixture: PoolClient): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const result = await fixture.query<{ reached: boolean }>(
        'SELECT clock_timestamp() > $1::timestamptz AS reached',
        [target],
      );
      if (result.rows[0]?.reached) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('database clock did not reach the expected instant');
  }

  // -------------------------------------------------------------------------
  // AC1 — valid logins pass, stale verification loses in both commit orders
  // -------------------------------------------------------------------------

  authTest(
    'rejects a stale login when an admin reset commits after verification',
    async (begin) => {
      const token = await adminToken(begin);
      const userId = await createUser({
        loginId: '2025000010',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const gate = stages.arm('verify');
      const pending = begin(() => login('2025000010', 'StudentPass123'));

      // The verification already happened; the admin reset now commits before
      // the login transaction can take its user-row lock.
      await gate.reached;
      await begin(() => resetPassword(token, userId, 'TemporaryPass123').expect(204));
      gate.release();

      const response = await pending;
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(await activeSessionCount(userId)).toBe(0);
      // Only the Admin's own successful login is audited; the rejected login
      // never wrote a success audit.
      expect(await auditCount('LOGIN_SUCCEEDED')).toBe(1);
      expect(await auditCount('PASSWORD_RESET')).toBe(1);

      await begin(() => login('2025000010', 'StudentPass123').expect(401));
      const resetLogin = await begin(() => login('2025000010', 'TemporaryPass123').expect(200));
      expect(resetLogin.body.data.user.mustChangePassword).toBe(true);
    },
    LONG,
  );

  authTest(
    'keeps the later revocation when a login finishes before the admin reset',
    async (begin) => {
      const token = await adminToken(begin);
      const userId = await createUser({
        loginId: '2025000015',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const session = await loginOk(begin, '2025000015', 'StudentPass123');
      expect(await activeSessionCount(userId)).toBe(1);

      await begin(() => resetPassword(token, userId, 'TemporaryPass123').expect(204));

      // The mutation is effective after the login: the earlier session must
      // be revoked and its refresh token rejected, not resurrected.
      const me = await begin(() =>
        request(app)
          .get('/api/v1/auth/me')
          .set('Authorization', bearer(session.accessToken))
          .expect(401),
      );
      expect(['SESSION_REVOKED', 'SESSION_INVALID']).toContain(me.body.error.code);
      const refreshed = await begin(() => refreshRequest(session.refreshToken).expect(401));
      expect(refreshed.body.error.code).toBe('REFRESH_INVALID');
      expect(await activeSessionCount(userId)).toBe(0);

      const resetLogin = await begin(() => login('2025000015', 'TemporaryPass123').expect(200));
      expect(resetLogin.body.data.user.mustChangePassword).toBe(true);
    },
    LONG,
  );

  authTest(
    'detects a role mutation that was reverted to its original value',
    async (begin) => {
      const token = await adminToken(begin);
      const userId = await createUser({
        loginId: '2025000011',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const gate = stages.arm('verify');
      const pending = begin(() => login('2025000011', 'StudentPass123'));
      await gate.reached;

      // Role A -> B -> A through the real Admin endpoints: the net identity
      // fields are identical to the verified snapshot, so only mutation
      // history (row version) can reveal that it is stale.
      const promoted = await begin(() => patchUser(token, userId, { role: 'LECTURER' }).expect(200));
      expect(promoted.body.data.role).toBe('LECTURER');
      const reverted = await begin(() => patchUser(token, userId, { role: 'STUDENT' }).expect(200));
      expect(reverted.body.data.role).toBe('STUDENT');
      expect(reverted.body.data.loginId).toBe('2025000011');

      gate.release();
      const response = await pending;
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(await activeSessionCount(userId)).toBe(0);
      expect(await auditCount('LOGIN_SUCCEEDED')).toBe(1);

      // The final database state is still valid, so a fresh login succeeds.
      const fresh = await begin(() => login('2025000011', 'StudentPass123').expect(200));
      expect(fresh.body.data.user.role).toBe('STUDENT');
      expect(await activeSessionCount(userId)).toBe(1);
    },
    LONG,
  );

  authTest(
    'accepts a login whose verified state was not superseded',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000019',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const gate = stages.arm('verify');
      const pending = begin(() => login('2025000019', 'StudentPass123'));
      await gate.reached;
      gate.release();

      const response = await pending;
      expect(response.status).toBe(200);
      expect(response.body.data.user.id).toBe(userId);
      expect(await activeSessionCount(userId)).toBe(1);
    },
    LONG,
  );

  authTest(
    'resets another Admin password without deadlocking on the audit actor lock',
    async (begin) => {
      const adminAId = await createAdmin();
      const adminBId = await createAdmin({
        loginId: '01401400002',
        fullName: 'Admin B',
      });
      const a = await loginOk(begin, TEST_ADMIN_LOGIN_ID, TEST_ADMIN_PASSWORD);
      const b = await loginOk(begin, '01401400002', TEST_ADMIN_PASSWORD);

      await begin(() => resetPassword(a.accessToken, adminBId, 'AdminPass5678').expect(204));

      expect(await activeSessionCount(adminBId)).toBe(0);
      expect(await activeSessionCount(adminAId)).toBe(1);
      await begin(() =>
        request(app)
          .get('/api/v1/auth/me')
          .set('Authorization', bearer(b.accessToken))
          .expect(401),
      );
      const bLogin = await begin(() => login('01401400002', 'AdminPass5678').expect(200));
      expect(bLogin.body.data.user.mustChangePassword).toBe(true);

      const audit = await getPool().query<{ actor_id: string }>(
        "SELECT actor_id FROM audit_logs WHERE action = 'PASSWORD_RESET'",
      );
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0]!.actor_id).toBe(adminAId);
    },
    LONG,
  );

  // -------------------------------------------------------------------------
  // AC2 — stale self password change loses to reset; reset state survives
  // -------------------------------------------------------------------------

  authTest(
    'keeps reset credentials when a self change verified the pre-reset password',
    async (begin) => {
      const token = await adminToken(begin);
      const userId = await createUser({
        loginId: '2025000012',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const session = await loginOk(begin, '2025000012', 'StudentPass123');

      const gate = stages.arm('verify');
      const pending = begin(
        () => request(app)
          .post('/api/v1/auth/change-password')
          .set('Authorization', bearer(session.accessToken))
          .send({
            currentPassword: 'StudentPass123',
            newPassword: 'StudentPass456',
            confirmPassword: 'StudentPass456',
          }),
      );
      // Current password was verified; the reset now commits before the
      // change-password transaction acquires the user lock.
      await gate.reached;
      await begin(() => resetPassword(token, userId, 'TemporaryPass123').expect(204));
      gate.release();

      const response = await pending;
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe('INVALID_PASSWORD');

      const row = await getPool().query<{
        password_hash: string;
        must_change_password: boolean;
      }>(
        'SELECT password_hash, must_change_password FROM users WHERE id = $1',
        [userId],
      );
      expect(row.rows[0]?.must_change_password).toBe(true);
      expect(await activeSessionCount(userId)).toBe(0);
      // The rejected stale request wrote no PASSWORD_CHANGED audit.
      expect(await auditCount('PASSWORD_CHANGED')).toBe(0);

      // Neither the old nor the rejected new password may be usable, and the
      // reset must still force its own password change.
      await begin(() => login('2025000012', 'StudentPass123').expect(401));
      await begin(() => login('2025000012', 'StudentPass456').expect(401));
      const resetLogin = await loginOk(begin, '2025000012', 'TemporaryPass123');
      expect(resetLogin.user.mustChangePassword).toBe(true);

      // The legitimate post-reset change still works.
      await begin(() =>
        request(app)
          .post('/api/v1/auth/change-password')
          .set('Authorization', bearer(resetLogin.accessToken))
          .send({
            currentPassword: 'TemporaryPass123',
            newPassword: 'StudentPass789',
            confirmPassword: 'StudentPass789',
          })
          .expect(204),
      );
      expect(await auditCount('PASSWORD_CHANGED')).toBe(1);

      await begin(() => login('2025000012', 'TemporaryPass123').expect(401));
      await begin(() => login('2025000012', 'StudentPass789').expect(200));
    },
    LONG,
  );

  // -------------------------------------------------------------------------
  // AC3 — exactly one refresh winner; loser never mutates/revokes the winner
  // -------------------------------------------------------------------------

  authTest(
    'keeps one refresh winner and a non-mutating loser under deterministic overlap',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000013',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const first = await loginOk(begin, '2025000013', 'StudentPass123');
      const before = await sessionRow(userId);
      expect(before).not.toBeNull();

      // The loser is paused before it locks or reads the session; the winner
      // then completes a full rotation.
      const gate = stages.arm('refreshBeforeLock');
      const loserPending = begin(() => refreshRequest(first.refreshToken));
      await gate.reached;

      const winnerResponse = await begin(() => refreshRequest(first.refreshToken).expect(200));
      const winner = winnerResponse.body.data as {
        accessToken: string;
        refreshToken: string;
      };
      // Snapshot after the winner finished and before the loser is released.
      const afterWinner = await anySessionRow(before!.id);
      expect(afterWinner).not.toBeNull();
      expect(afterWinner!.refresh_token_hash).toBe(hashToken(winner.refreshToken));
      expect(afterWinner!.is_active).toBe(true);
      expect(afterWinner!.revoked_at).toBeNull();

      gate.release();
      const loser = await loserPending;
      expect(loser.status).toBe(401);
      expect(loser.body.error.code).toBe('REFRESH_INVALID');

      // The loser changed nothing: hash, expiry, activity, status, revocation.
      const afterLoser = await anySessionRow(before!.id);
      expect(afterLoser).toEqual(afterWinner);
      expect(new Date(afterLoser!.expires_at).getTime()).toBe(
        new Date(before!.expires_at).getTime(),
      );

      await begin(() =>
        request(app)
          .get('/api/v1/auth/me')
          .set('Authorization', bearer(winner.accessToken))
          .expect(200),
      );
      await begin(() => refreshRequest(first.refreshToken).expect(401));
    },
    LONG,
  );

  authTest(
    'makes a request waiting on the session row lock lose cleanly after the winner rotates',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000031',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const first = await loginOk(begin, '2025000031', 'StudentPass123');
      const before = await sessionRow(userId);

      // First request holds the real session row lock (paused after its
      // locked lookup); the second request must block on that same row and be
      // proven to wait on the first request's backend PID.
      const gate = stages.arm('refreshAfterLock');
      const winnerPending = begin(() => refreshRequest(first.refreshToken));
      await gate.reached;
      const holderPid = stages.pidFor('refreshAfterLock');
      expect(holderPid).toBeDefined();
      const loserPending = begin(() => refreshRequest(first.refreshToken));
      const waiter = await waitForBlockedBy(holderPid!, '%auth_sessions%');
      expect(waiter.waiterPid).not.toBe(holderPid);

      gate.release();
      const winnerResponse = await winnerPending;
      expect(winnerResponse.status).toBe(200);
      const loser = await loserPending;
      expect(loser.status).toBe(401);
      expect(loser.body.error.code).toBe('REFRESH_INVALID');

      const after = await anySessionRow(before!.id);
      expect(after!.refresh_token_hash).toBe(
        hashToken((winnerResponse.body.data as { refreshToken: string }).refreshToken),
      );
      expect(after!.is_active).toBe(true);
      expect(after!.revoked_at).toBeNull();
      expect(await activeSessionCount(userId)).toBe(1);
    },
    LONG,
  );

  authTest(
    'does not revoke a session another request refreshed near the idle boundary',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000016',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const first = await loginOk(begin, '2025000016', 'StudentPass123');
      // Still inside the 8h idle window, but close enough that a stale
      // pre-check could misjudge it if it used the wrong timestamp.
      await getPool().query(
        "UPDATE auth_sessions SET last_seen_at = now() - interval '7 hours' WHERE user_id = $1 AND is_active = true",
        [userId],
      );
      const before = await sessionRow(userId);

      const gate = stages.arm('refreshBeforeLock');
      const loserPending = begin(() => refreshRequest(first.refreshToken));
      await gate.reached;

      const winnerResponse = await begin(() => refreshRequest(first.refreshToken).expect(200));
      const afterWinner = await anySessionRow(before!.id);
      gate.release();

      const loser = await loserPending;
      expect(loser.status).toBe(401);
      expect(loser.body.error.code).toBe('REFRESH_INVALID');

      const afterLoser = await anySessionRow(before!.id);
      expect(afterLoser).toEqual(afterWinner);
      expect(afterLoser!.is_active).toBe(true);
      expect(afterLoser!.revoked_at).toBeNull();
      expect(afterLoser!.refresh_token_hash).toBe(
        hashToken((winnerResponse.body.data as { refreshToken: string }).refreshToken),
      );
      expect(new Date(afterLoser!.last_seen_at).getTime()).toBeGreaterThanOrEqual(
        new Date(before!.last_seen_at).getTime(),
      );
    },
    LONG,
  );

  authTest(
    'does not resurrect a revoked session when refresh waits while logout commits',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000020',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const session = await loginOk(begin, '2025000020', 'StudentPass123');
      const before = await sessionRow(userId);

      const gate = stages.arm('refreshBeforeLock');
      const pending = begin(() => refreshRequest(session.refreshToken));
      await gate.reached;
      await begin(
        () => request(app)
          .post('/api/v1/auth/logout')
          .set('Authorization', bearer(session.accessToken))
          .expect(204),
      );
      const afterLogout = await anySessionRow(before!.id);
      gate.release();

      const response = await pending;
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('REFRESH_INVALID');
      expect(await activeSessionCount(userId)).toBe(0);

      const afterLoser = await anySessionRow(before!.id);
      expect(afterLoser).toEqual(afterLogout);
      expect(afterLoser!.is_active).toBe(false);
      expect(afterLoser!.revoked_at).not.toBeNull();
    },
    LONG,
  );

  authTest(
    'does not extend the absolute limit and never moves activity backwards on refresh',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000021',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const session = await loginOk(begin, '2025000021', 'StudentPass123');
      const before = await sessionRow(userId);

      const first = await begin(() => refreshRequest(session.refreshToken).expect(200));
      const afterFirst = await sessionRow(userId);
      expect(new Date(afterFirst!.expires_at).getTime()).toBe(
        new Date(before!.expires_at).getTime(),
      );
      expect(new Date(afterFirst!.last_seen_at).getTime()).toBeGreaterThanOrEqual(
        new Date(before!.last_seen_at).getTime(),
      );

      const second = await begin(() =>
        refreshRequest(
          (first.body.data as { refreshToken: string }).refreshToken,
        ).expect(200),
      );
      const afterSecond = await sessionRow(userId);
      expect(new Date(afterSecond!.expires_at).getTime()).toBe(
        new Date(before!.expires_at).getTime(),
      );
      expect(new Date(afterSecond!.last_seen_at).getTime()).toBeGreaterThanOrEqual(
        new Date(afterFirst!.last_seen_at).getTime(),
      );
      expect(second.status).toBe(200);
    },
    LONG,
  );

  authTest(
    'accepts a refresh just inside the idle boundary',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000032',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const session = await loginOk(begin, '2025000032', 'StudentPass123');
      await getPool().query(
        "UPDATE auth_sessions SET last_seen_at = clock_timestamp() - interval '7 hours 59 minutes 59 seconds' WHERE user_id = $1 AND is_active = true",
        [userId],
      );

      await begin(() => refreshRequest(session.refreshToken).expect(200));
      expect(await activeSessionCount(userId)).toBe(1);
    },
    LONG,
  );

  // -------------------------------------------------------------------------
  // AC4 — logout/VARK contention, post-lock expiry waits, contract preservation
  // -------------------------------------------------------------------------

  authTest(
    'serializes logout against a concurrent login without a lock cycle',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000022',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const session = await loginOk(begin, '2025000022', 'StudentPass123');

      const logoutGate = stages.arm('audit:LOGOUT');
      const logoutPending = begin(
        () => request(app)
          .post('/api/v1/auth/logout')
          .set('Authorization', bearer(session.accessToken)),
      );
      // Logout already holds its lock order (users -> auth_sessions) and is
      // paused immediately before the audit insert. Its backend PID is the
      // transaction that holds the user lock the login needs.
      await logoutGate.reached;
      const logoutPid = stages.pidFor('LOGOUT');
      expect(logoutPid).toBeDefined();

      // Confirm the login is actually blocked by that same transaction while
      // it waits for the user row, then release the holder.
      const loginPending = begin(() => login('2025000022', 'StudentPass123'));
      const waiter = await waitForBlockedBy(logoutPid!, '%FROM users%FOR UPDATE%');
      expect(waiter.waiterPid).not.toBe(logoutPid);
      logoutGate.release();

      const logoutResponse = await logoutPending;
      const loginResponse = await loginPending;
      expect(logoutResponse.status).toBe(204);
      expect(loginResponse.status).toBe(200);
      expect(await activeSessionCount(userId)).toBe(1);
      expect(await auditCount('LOGOUT')).toBe(1);
      // Initial login plus the login that ran while logout was still open.
      expect(await auditCount('LOGIN_SUCCEEDED')).toBe(2);
    },
    LONG,
  );

  authTest(
    'serializes VARK selection against a concurrent login without a lock cycle',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000023',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const session = await loginOk(begin, '2025000023', 'StudentPass123');

      const varkGate = stages.arm('audit:VARK_SELECTED');
      const varkPending = begin(
        () => request(app)
          .post('/api/v1/auth/vark')
          .set('Authorization', bearer(session.accessToken))
          .send({ vark: 'VISUAL' }),
      );
      // VARK preference locks the user row while writing the account value,
      // paused before its audit insert. Its backend PID is the holder to match.
      await varkGate.reached;
      const varkPid = stages.pidFor('VARK_SELECTED');
      expect(varkPid).toBeDefined();

      const loginPending = begin(() => login('2025000023', 'StudentPass123'));
      const waiter = await waitForBlockedBy(varkPid!, '%FROM users%FOR UPDATE%');
      expect(waiter.waiterPid).not.toBe(varkPid);
      varkGate.release();

      const varkResponse = await varkPending;
      const loginResponse = await loginPending;
      expect(varkResponse.status).toBe(200);
      expect(varkResponse.body.data.activeVark).toBe('VISUAL');
      expect(loginResponse.status).toBe(200);
      expect(loginResponse.body.data.activeVark).toBe('VISUAL');
      expect(loginResponse.body.data.varkRequired).toBe(false);
      expect(await activeSessionCount(userId)).toBe(1);

      const newSession = loginResponse.body.data as {
        accessToken: string;
        user: { role: string; status: string; mustChangePassword: boolean };
      };
      expect(newSession.user.role).toBe('STUDENT');
      expect(newSession.user.status).toBe('ACTIVE');
      expect(newSession.user.mustChangePassword).toBe(false);
      const me = await begin(() =>
        request(app)
          .get('/api/v1/auth/me')
          .set('Authorization', bearer(newSession.accessToken))
          .expect(200),
      );
      expect(me.body.data.activeVark).toBe('VISUAL');
    },
    LONG,
  );

  authTest(
    'serializes two concurrent Admin resets without a lock cycle',
    async (begin) => {
      const adminAId = await createAdmin();
      await createAdmin({ loginId: '01401400002', fullName: 'Admin B' });
      const targetCId = await createAdmin({
        loginId: '01401400003',
        fullName: 'Admin C',
      });
      const targetDId = await createAdmin({
        loginId: '01401400004',
        fullName: 'Admin D',
      });
      const a = await loginOk(begin, TEST_ADMIN_LOGIN_ID, TEST_ADMIN_PASSWORD);
      const b = await loginOk(begin, '01401400002', TEST_ADMIN_PASSWORD);

      // Two resets that genuinely overlap on the shared Admin mutation lock:
      // A holds the advisory lock (and the active-admin rows) and is paused
      // before its audit insert, while B's reset queues on the same advisory
      // key instead of forming an actor/target row-lock cycle.
      const gate = stages.arm('audit:PASSWORD_RESET');
      const resetCPending = begin(
        () => resetPassword(a.accessToken, targetCId, 'AdminPass5678'),
      );
      await gate.reached;
      const resetHolderPid = stages.pidFor('PASSWORD_RESET');
      expect(resetHolderPid).toBeDefined();

      // B's reset must wait on the Admin mutation lock held by A's
      // transaction, identified by its backend PID and database.
      const resetDPending = begin(
        () => resetPassword(b.accessToken, targetDId, 'AdminPass9012'),
      );
      const waiter = await waitForBlockedByInFixture(
        resetHolderPid!,
        '%pg_advisory_xact_lock%',
      );
      expect(waiter.waiterPid).not.toBe(resetHolderPid);

      gate.release();
      const [resetCResponse, resetDResponse] = await Promise.all([
        resetCPending,
        resetDPending,
      ]);
      expect(resetCResponse.status).toBe(204);
      expect(resetDResponse.status).toBe(204);

      expect(await auditCount('PASSWORD_RESET')).toBe(2);
      expect(await activeSessionCount(adminAId)).toBe(1);
      expect(await begin(() => login('01401400003', 'AdminPass5678').expect(200))).toBeTruthy();
      expect(await begin(() => login('01401400004', 'AdminPass9012').expect(200))).toBeTruthy();
    },
    LONG,
  );

  authTest(
    'decides absolute expiry after waiting on the session row lock',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000033',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const session = await loginOk(begin, '2025000033', 'StudentPass123');
      // The session will cross its absolute limit while the refresh waits.
      // The 2.5s window keeps the session valid when the waiter relationship
      // is confirmed, so the later expiry is caused by the wait itself.
      await getPool().query(
        "UPDATE auth_sessions SET expires_at = clock_timestamp() + interval '2500 milliseconds' WHERE user_id = $1 AND is_active = true",
        [userId],
      );
      const before = await sessionRow(userId);
      const target = new Date(before!.expires_at);

      const lock = await holdSessionRowLock(userId);
      let pending: Promise<import('supertest').Response>;
      try {
        pending = begin(() => refreshRequest(session.refreshToken));
        // Prove the refresh is waiting on this fixture's real row lock and
        // that the session is still inside its absolute window at the moment
        // the waiter relationship is observed with the database clock.
        const waiter = await waitForLockWaiter(lock.pid);
        expect(waiter.waiterPid).not.toBe(lock.pid);
        expect(waiter.observedAt.getTime()).toBeLessThan(target.getTime() - 500);
        // Wait until the database clock is past the limit, with margin, and
        // record the clock again immediately before releasing the lock.
        await waitUntilDatabaseClock(new Date(target.getTime() + 150), lock.fixture);
        const releasedAt = await databaseNow(lock.fixture);
        expect(releasedAt.getTime()).toBeGreaterThan(target.getTime());
        // Release the lock without changing the row contents.
        await lock.fixture.query('COMMIT');
      } catch (error) {
        await lock.fixture.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        lock.fixture.release();
      }

      const response = await pending;
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('SESSION_EXPIRED');
      expect(response.body.error.message).toBe('Sesi sudah berakhir. Silakan login ulang.');

      const after = await anySessionRow(before!.id);
      expect(after!.is_active).toBe(false);
      expect(after!.revoked_at).not.toBeNull();
      expect(after!.refresh_token_hash).toBe(before!.refresh_token_hash);
      expect(await activeSessionCount(userId)).toBe(0);
    },
    LONG,
  );

  authTest(
    'decides idle expiry after waiting on the session row lock',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000034',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const session = await loginOk(begin, '2025000034', 'StudentPass123');
      const idleMs = parseDurationMs(process.env.SESSION_IDLE_TTL, '8h');
      // Keep the session valid for ~2.5s after the update; confirmation of the
      // waiter relationship and the later release both happen inside/after
      // this controlled window.
      await getPool().query(
        "UPDATE auth_sessions SET last_seen_at = clock_timestamp() - ($2::double precision * interval '1 millisecond') WHERE user_id = $1 AND is_active = true",
        [userId, idleMs - 2500],
      );
      const before = await sessionRow(userId);
      const target = new Date(before!.last_seen_at.getTime() + idleMs);

      const lock = await holdSessionRowLock(userId);
      let pending: Promise<import('supertest').Response>;
      try {
        pending = begin(() => refreshRequest(session.refreshToken));
        const waiter = await waitForLockWaiter(lock.pid);
        expect(waiter.waiterPid).not.toBe(lock.pid);
        // Still inside the idle window at the observed blocker/waiter moment.
        expect(waiter.observedAt.getTime()).toBeLessThan(target.getTime() - 500);
        // Cross the idle boundary while the row lock is still held, with a
        // margin, then record the database clock immediately before release.
        await waitUntilDatabaseClock(new Date(target.getTime() + 150), lock.fixture);
        const releasedAt = await databaseNow(lock.fixture);
        expect(releasedAt.getTime()).toBeGreaterThan(target.getTime());
        await lock.fixture.query('COMMIT');
      } catch (error) {
        await lock.fixture.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        lock.fixture.release();
      }

      const response = await pending;
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('SESSION_EXPIRED');
      expect(response.body.error.message).toBe('Sesi tidak aktif terlalu lama.');

      const after = await anySessionRow(before!.id);
      expect(after!.is_active).toBe(false);
      expect(after!.revoked_at).not.toBeNull();
      expect(after!.refresh_token_hash).toBe(before!.refresh_token_hash);
      expect(await activeSessionCount(userId)).toBe(0);
    },
    LONG,
  );

  authTest(
    'applies the absolute limit when time reaches expires_at',
    async (begin) => {
      const userId = await createUser({
        loginId: '2025000024',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const session = await loginOk(begin, '2025000024', 'StudentPass123');
      await getPool().query(
        'UPDATE auth_sessions SET expires_at = clock_timestamp() WHERE user_id = $1 AND is_active = true',
        [userId],
      );

      const refreshed = await begin(() => refreshRequest(session.refreshToken).expect(401));
      expect(refreshed.body.error.code).toBe('SESSION_EXPIRED');
      expect(await activeSessionCount(userId)).toBe(0);
    },
    LONG,
  );

  authTest(
    'keeps the account VARK when the Admin resets the password',
    async (begin) => {
      const token = await adminToken(begin);
      const userId = await createUser({
        loginId: '2025000031',
        password: 'StudentPass123',
        role: 'STUDENT',
      });

      const first = await loginOk(begin, '2025000031', 'StudentPass123');
      await begin(() =>
        request(app)
          .post('/api/v1/auth/vark')
          .set('Authorization', bearer(first.accessToken))
          .send({ vark: 'VISUAL' })
          .expect(200),
      );

      await begin(() => resetPassword(token, userId, 'TemporaryPass123').expect(204));

      const resetLogin = await loginOk(begin, '2025000031', 'TemporaryPass123');
      expect(resetLogin.user.mustChangePassword).toBe(true);
      expect(resetLogin.varkRequired).toBe(false);
      expect(resetLogin.activeVark).toBe('VISUAL');

      // The password gate still runs before any preference change.
      const blocked = await begin(() =>
        request(app)
          .post('/api/v1/auth/vark')
          .set('Authorization', bearer(resetLogin.accessToken))
          .send({ vark: 'AURAL' })
          .expect(403),
      );
      expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');

      await begin(() =>
        request(app)
          .post('/api/v1/auth/change-password')
          .set('Authorization', bearer(resetLogin.accessToken))
          .send({
            currentPassword: 'TemporaryPass123',
            newPassword: 'StudentPass456',
            confirmPassword: 'StudentPass456',
          })
          .expect(204),
      );

      // The forced re-login after a password change does not lose VARK.
      const finalLogin = await loginOk(begin, '2025000031', 'StudentPass456');
      expect(finalLogin.varkRequired).toBe(false);
      expect(finalLogin.activeVark).toBe('VISUAL');
    },
    LONG,
  );

  authTest(
    'keeps the must-change gate after a reset even when a login was in flight',
    async (begin) => {
      const token = await adminToken(begin);
      const userId = await createUser({
        loginId: '2025000025',
        password: 'StudentPass123',
        role: 'STUDENT',
      });
      const gate = stages.arm('verify');
      const pending = begin(() => login('2025000025', 'StudentPass123'));
      await gate.reached;
      await begin(() => resetPassword(token, userId, 'TemporaryPass123').expect(204));
      gate.release();
      await pending;

      const resetLogin = await loginOk(begin, '2025000025', 'TemporaryPass123');
      expect(resetLogin.user.mustChangePassword).toBe(true);
      expect(resetLogin.user.role).toBe('STUDENT');
      const me = await begin(() =>
        request(app)
          .get('/api/v1/auth/me')
          .set('Authorization', bearer(resetLogin.accessToken))
          .expect(200),
      );
      expect(me.body.data.mustChangePassword).toBe(true);

      // This endpoint runs requirePasswordChanged, so the reset flag must be
      // enforced by the real middleware and not just be a response field.
      const blocked = await begin(() =>
        request(app)
          .post('/api/v1/auth/vark')
          .set('Authorization', bearer(resetLogin.accessToken))
          .send({ vark: 'VISUAL' })
          .expect(403),
      );
      expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    },
    LONG,
  );
});
