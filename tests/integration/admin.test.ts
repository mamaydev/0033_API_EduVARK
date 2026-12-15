import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { getPool } from '../../src/db/client';
import { resetLoginThrottle } from '../../src/lib/login-throttle';
import { ADMIN_ACCOUNT_MUTATION_LOCK_ID } from '../../src/modules/admin/admin.repository';
import {
  createAdmin,
  closeDb,
  createClass,
  createUser,
  resetDb,
  TEST_ADMIN_LOGIN_ID,
  TEST_ADMIN_PASSWORD,
} from '../helpers/db';

const app = createApp();
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

async function login(loginId: string, password: string) {
  const response = await request(app)
    .post('/api/v1/auth/login')
    .send({ loginId, password })
    .expect(200);
  return response.body.data as {
    accessToken: string;
    refreshToken: string;
    user: { id: string; role: string };
  };
}

function bearer(token: string): string {
  return 'Bearer ' + token;
}

async function auditCount(action: string, entityId: string): Promise<number> {
  const result = await getPool().query<{ count: string }>(
    'SELECT count(*)::text AS count FROM audit_logs WHERE action = $1 AND entity_id = $2',
    [action, entityId],
  );
  return Number(result.rows[0]?.count ?? '0');
}

async function expectAccountStatus(userId: string, status: 'ACTIVE' | 'INACTIVE') {
  const result = await getPool().query<{ status: string }>(
    'SELECT status FROM users WHERE id = $1',
    [userId],
  );
  expect(result.rows[0]?.status).toBe(status);
}

function refreshWith(refreshToken: string) {
  return request(app).post('/api/v1/auth/refresh').send({ refreshToken });
}

async function latestSessionId(userId: string): Promise<string> {
  const result = await getPool().query<{ id: string }>(
    `
      SELECT id FROM auth_sessions
      WHERE user_id = $1 AND is_active = true
      ORDER BY created_at DESC
      LIMIT 1
    `,
    [userId],
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error('Active session not found');
  return id;
}

/**
 * Wait until the expected number of requests are queued on the Admin mutation
 * lock. The observation is bound to this fixture's database, the exact
 * advisory key, and (when provided) the backend PID holding it, so an
 * unrelated lock elsewhere cannot satisfy the assertion.
 */
async function waitForAdminMutationWaiters(
  expected: number,
  blockerPid?: number,
): Promise<number[]> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await getPool().query<{ pid: number }>(
      `
        SELECT l.pid
        FROM pg_locks l
        JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory'
          AND NOT l.granted
          AND l.database = (
            SELECT oid FROM pg_database WHERE datname = current_database()
          )
          AND l.classid = 0
          AND l.objid = $1::oid
          AND l.objsubid = 1
          AND a.datname = current_database()
        ORDER BY l.pid
      `,
      [ADMIN_ACCOUNT_MUTATION_LOCK_ID],
    );

    if (result.rows.length >= expected) {
      const pids = result.rows.map((row) => row.pid);
      if (blockerPid === undefined) return pids;

      const blockedByHolder = await getPool().query<{ pid: number }>(
        `
          SELECT pid
          FROM pg_stat_activity
          WHERE pid = ANY($1::int[])
            AND $2 = ANY(pg_blocking_pids(pid))
          ORDER BY pid
        `,
        [pids, blockerPid],
      );
      if (blockedByHolder.rows.length >= expected) {
        return blockedByHolder.rows.map((row) => row.pid);
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    'Expected ' + expected + ' request(s) to wait on the Admin mutation lock',
  );
}

/**
 * Hold the Admin mutation lock, start the request so it queues, apply a
 * concurrent actor mutation, then release the lock. This reproduces the
 * "middleware state overtaken while waiting" window deterministically.
 */
async function withActorChangedWhileWaiting<T>(
  start: () => Promise<T>,
  mutateActor: () => Promise<void>,
): Promise<T> {
  const blocker = await getPool().connect();
  const blockerPid = (
    await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
  ).rows[0]!.pid;
  await blocker.query('BEGIN');
  await blocker.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_ACCOUNT_MUTATION_LOCK_ID]);
  let pending: Promise<T> | undefined;
  let failure: unknown;
  try {
    pending = start();
    await waitForAdminMutationWaiters(1, blockerPid);
    await mutateActor();
  } catch (error) {
    failure = error;
  } finally {
    // Always release the queued request before leaving the helper, otherwise a
    // failed mutation leaves an orphan request that deadlocks the next TRUNCATE.
    await blocker
      .query(failure === undefined ? 'COMMIT' : 'ROLLBACK')
      .catch(() => undefined);
    blocker.release();
  }

  try {
    const result = await pending;
    if (failure !== undefined) throw failure;
    return result;
  } catch (error) {
    if (failure !== undefined) throw failure;
    throw error;
  }
}

async function adminLogin(): Promise<{ token: string; userId: string }> {
  const userId = await createAdmin();
  const data = await login(TEST_ADMIN_LOGIN_ID, TEST_ADMIN_PASSWORD);
  return { token: data.accessToken, userId };
}

async function createStudentViaApi(
  token: string,
  loginId: string,
): Promise<{
  id: string;
  loginId: string;
  enrollmentId: string | null;
  enrollmentStatus: 'ACTIVE' | 'LEFT' | null;
  classCode: string | null;
  className: string | null;
}> {
  const response = await request(app)
    .post('/api/v1/admin/users')
    .set('Authorization', bearer(token))
    .send({
      loginId,
      fullName: 'Student ' + loginId,
      role: 'STUDENT',
      temporaryPassword: 'StudentPass123',
    })
    .expect(201);
  return response.body.data;
}

describeDb('admin integration', () => {
  beforeEach(async () => {
    await resetDb();
    await createClass();
    resetLoginThrottle();
  });

  afterAll(async () => {
    await closeDb();
  });

  it('creates a student with enrollment and lists users', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000101');

    expect(student.enrollmentId).toBeTruthy();
    expect(student.enrollmentStatus).toBe('ACTIVE');
    expect(student.classCode).toBe('IBD-01');
    expect(student.className).toBe('Implementasi Basis Data');

    const list = await request(app)
      .get('/api/v1/admin/users')
      .set('Authorization', bearer(admin.token))
      .expect(200);

    expect(list.body.meta.total).toBe(2);
    expect(list.body.data.some((item: { loginId: string }) => item.loginId === '2025000101')).toBe(true);

    const studentLogin = await login('2025000101', 'StudentPass123');
    expect(studentLogin.user.role).toBe('STUDENT');
  });

  it('rejects duplicate login IDs', async () => {
    const admin = await adminLogin();
    await createStudentViaApi(admin.token, '2025000102');

    const response = await request(app)
      .post('/api/v1/admin/users')
      .set('Authorization', bearer(admin.token))
      .send({
        loginId: '2025000102',
        fullName: 'Duplicate',
        role: 'STUDENT',
        temporaryPassword: 'StudentPass123',
      })
      .expect(409);

    expect(response.body.error.code).toBe('LOGIN_ID_TAKEN');
  });

  it('enforces the 200-character temporary password bound on create', async () => {
    const admin = await adminLogin();
    const longPassword = 'a'.repeat(200);

    const created = await request(app)
      .post('/api/v1/admin/users')
      .set('Authorization', bearer(admin.token))
      .send({
        loginId: '2025000301',
        fullName: 'Password Panjang',
        role: 'STUDENT',
        temporaryPassword: longPassword,
      })
      .expect(201);
    expect(created.body.data.loginId).toBe('2025000301');
    const session = await login('2025000301', longPassword);
    expect(session.user.role).toBe('STUDENT');

    const tooLong = await request(app)
      .post('/api/v1/admin/users')
      .set('Authorization', bearer(admin.token))
      .send({
        loginId: '2025000302',
        fullName: 'Password Terlalu Panjang',
        role: 'STUDENT',
        temporaryPassword: 'a'.repeat(201),
      })
      .expect(422);
    expect(tooLong.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('requires 10–11 digit academic identifiers for new accounts', async () => {
    const admin = await adminLogin();

    for (const loginId of ['202500020', '202500020012', 'student-x']) {
      const response = await request(app)
        .post('/api/v1/admin/users')
        .set('Authorization', bearer(admin.token))
        .send({
          loginId,
          fullName: 'Invalid ID',
          role: 'STUDENT',
          temporaryPassword: 'StudentPass123',
        })
        .expect(422);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }

    const valid = await createStudentViaApi(admin.token, '20250002001');
    expect(valid.loginId).toBe('20250002001');
  });

  it('updates a role, revokes sessions, clears student VARK, and assigns the new role', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000103');
    const tempLogin = await login('2025000103', 'StudentPass123');
    await request(app)
      .post('/api/v1/auth/change-password')
      .set('Authorization', bearer(tempLogin.accessToken))
      .send({
        currentPassword: 'StudentPass123',
        newPassword: 'StudentPass456',
        confirmPassword: 'StudentPass456',
      })
      .expect(204);
    const studentLogin = await login('2025000103', 'StudentPass456');
    await request(app)
      .post('/api/v1/auth/vark')
      .set('Authorization', bearer(studentLogin.accessToken))
      .send({ vark: 'VISUAL' })
      .expect(200);

    const updated = await request(app)
      .patch('/api/v1/admin/users/' + student.id)
      .set('Authorization', bearer(admin.token))
      .send({ role: 'LECTURER' })
      .expect(200);

    expect(updated.body.data.role).toBe('LECTURER');
    expect(updated.body.data.teachingAssignmentId).toBeTruthy();
    expect(updated.body.data.enrollmentId).toBeNull();

    // VARK is a student preference; leaving STUDENT removes it so no
    // dangling preference remains on the account.
    const vark = await getPool().query<{ vark_type: string | null }>(
      'SELECT vark_type FROM users WHERE id = $1',
      [student.id],
    );
    expect(vark.rows[0]!.vark_type).toBeNull();

    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', bearer(studentLogin.accessToken))
      .expect(401);

    const lecturerLogin = await login('2025000103', 'StudentPass456');
    expect(lecturerLogin.user.role).toBe('LECTURER');
  });

  it('resets a password and invalidates existing sessions', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000104');
    const studentLogin = await login('2025000104', 'StudentPass123');

    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reset-password')
      .set('Authorization', bearer(admin.token))
      .send({ temporaryPassword: 'TemporaryPass123' })
      .expect(204);

    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', bearer(studentLogin.accessToken))
      .expect(401);

    const newLogin = await login('2025000104', 'TemporaryPass123');
    expect(newLogin.user.role).toBe('STUDENT');
  });

  it('enforces the 200-character temporary password bound on reset', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000303');
    const longPassword = 'b'.repeat(200);

    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reset-password')
      .set('Authorization', bearer(admin.token))
      .send({ temporaryPassword: longPassword })
      .expect(204);
    const session = await login('2025000303', longPassword);
    expect(session.user.role).toBe('STUDENT');

    const tooLong = await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reset-password')
      .set('Authorization', bearer(admin.token))
      .send({ temporaryPassword: 'b'.repeat(201) })
      .expect(422);
    expect(tooLong.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('deactivates an account and blocks login', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000105');

    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);

    await request(app)
      .post('/api/v1/auth/login')
      .send({ loginId: '2025000105', password: 'StudentPass123' })
      .expect(403);
  });

  it('protects the last active admin', async () => {
    const admin = await adminLogin();

    const response = await request(app)
      .post('/api/v1/admin/users/' + admin.userId + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(409);

    expect(response.body.error.code).toBe('LAST_ADMIN_PROTECTED');
  });

  it('blocks students from admin endpoints', async () => {
    const admin = await adminLogin();
    await createStudentViaApi(admin.token, '2025000106');
    const studentLogin = await login('2025000106', 'StudentPass123');

    const response = await request(app)
      .get('/api/v1/admin/users')
      .set('Authorization', bearer(studentLogin.accessToken))
      .expect(403);

    expect(response.body.error.code).toBe('FORBIDDEN');
  });

  it('marks an enrollment as LEFT and can reactivate it', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000107');

    const left = await request(app)
      .patch('/api/v1/admin/enrollments/' + student.enrollmentId)
      .set('Authorization', bearer(admin.token))
      .send({ status: 'LEFT' })
      .expect(200);

    expect(left.body.data.status).toBe('LEFT');
    expect(left.body.data.leftAt).toBeTruthy();

    const leftUser = await request(app)
      .get('/api/v1/admin/users/' + student.id)
      .set('Authorization', bearer(admin.token))
      .expect(200);
    expect(leftUser.body.data.enrollmentId).toBe(student.enrollmentId);
    expect(leftUser.body.data.enrollmentStatus).toBe('LEFT');

    const active = await request(app)
      .patch('/api/v1/admin/enrollments/' + student.enrollmentId)
      .set('Authorization', bearer(admin.token))
      .send({ status: 'ACTIVE' })
      .expect(200);

    expect(active.body.data.status).toBe('ACTIVE');
    expect(active.body.data.leftAt).toBeNull();

    const activeUser = await request(app)
      .get('/api/v1/admin/users/' + student.id)
      .set('Authorization', bearer(admin.token))
      .expect(200);
    expect(activeUser.body.data.enrollmentStatus).toBe('ACTIVE');
  });

  it('refuses to create a student without an active class', async () => {
    await resetDb();
    const adminId = await createAdmin();
    expect(adminId).toBeTruthy();

    const admin = await login(TEST_ADMIN_LOGIN_ID, TEST_ADMIN_PASSWORD);

    const response = await request(app)
      .post('/api/v1/admin/users')
      .set('Authorization', bearer(admin.accessToken))
      .send({
        loginId: '2025000199',
        fullName: 'No Class',
        role: 'STUDENT',
        temporaryPassword: 'StudentPass123',
      })
      .expect(409);

    expect(response.body.error.code).toBe('NO_ACTIVE_CLASS');
  });

  it('reactivates an inactive account and records exactly one audit event', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000110');
    const before = await getPool().query<{
      created_at: Date;
      password_hash: string;
    }>('SELECT created_at, password_hash FROM users WHERE id = $1', [student.id]);

    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);

    const reactivated = await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reactivate')
      .set('Authorization', bearer(admin.token))
      .expect(200);

    expect(reactivated.body.data.id).toBe(student.id);
    expect(reactivated.body.data.loginId).toBe('2025000110');
    expect(reactivated.body.data.status).toBe('ACTIVE');
    expect(reactivated.body.data.enrollmentId).toBe(student.enrollmentId);
    expect(reactivated.body.data.enrollmentStatus).toBe('ACTIVE');
    expect(reactivated.body.data.mustChangePassword).toBe(true);
    expect(await auditCount('ACCOUNT_REACTIVATED', student.id)).toBe(1);

    // The list representation must agree with the detail response.
    const list = await request(app)
      .get('/api/v1/admin/users?q=2025000110')
      .set('Authorization', bearer(admin.token))
      .expect(200);
    const listed = list.body.data.find(
      (item: { id: string }) => item.id === student.id,
    );
    expect(listed.status).toBe('ACTIVE');
    expect(listed.enrollmentStatus).toBe('ACTIVE');

    // An already active account is returned as-is: no second status write and
    // no duplicate audit event.
    const repeated = await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reactivate')
      .set('Authorization', bearer(admin.token))
      .expect(200);
    expect(repeated.body.data.status).toBe('ACTIVE');
    expect(await auditCount('ACCOUNT_REACTIVATED', student.id)).toBe(1);

    const after = await getPool().query<{
      created_at: Date;
      password_hash: string;
    }>('SELECT created_at, password_hash FROM users WHERE id = $1', [student.id]);
    expect(after.rows[0]?.created_at).toEqual(before.rows[0]?.created_at);
    expect(after.rows[0]?.password_hash).toBe(before.rows[0]?.password_hash);
    expect(await auditCount('ACCOUNT_DEACTIVATED', student.id)).toBe(1);
  });

  it('enforces the reactivation endpoint contract for auth, role, validation, and target', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000111');

    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);

    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reactivate')
      .expect(401);

    const wrongRoleStudent = await createStudentViaApi(admin.token, '2025000115');
    const studentSession = await login('2025000115', 'StudentPass123');
    expect(studentSession.user.id).toBe(wrongRoleStudent.id);
    const wrongRole = await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reactivate')
      .set('Authorization', bearer(studentSession.accessToken))
      .expect(403);
    expect(wrongRole.body.error.code).toBe('FORBIDDEN');

    const invalidId = await request(app)
      .post('/api/v1/admin/users/not-a-uuid/reactivate')
      .set('Authorization', bearer(admin.token))
      .expect(422);
    expect(invalidId.body.error.code).toBe('VALIDATION_ERROR');

    const missing = await request(app)
      .post('/api/v1/admin/users/' + randomUUID() + '/reactivate')
      .set('Authorization', bearer(admin.token))
      .expect(404);
    expect(missing.body.error.code).toBe('USER_NOT_FOUND');

    // A still-gated Admin cannot operate the endpoint until the password is
    // changed, matching every other Admin route.
    await createUser({
      loginId: '01401400009',
      password: 'AdminPass1234',
      role: 'ADMIN',
      mustChangePassword: true,
    });
    const gatedAdmin = await login('01401400009', 'AdminPass1234');
    const gated = await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reactivate')
      .set('Authorization', bearer(gatedAdmin.accessToken))
      .expect(403);
    expect(gated.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
  });

  it('keeps a LEFT enrollment and the account identity across deactivation and reactivation', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000112');

    await request(app)
      .patch('/api/v1/admin/enrollments/' + student.enrollmentId)
      .set('Authorization', bearer(admin.token))
      .send({ status: 'LEFT' })
      .expect(200);

    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);

    const reactivated = await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reactivate')
      .set('Authorization', bearer(admin.token))
      .expect(200);

    expect(reactivated.body.data.status).toBe('ACTIVE');
    expect(reactivated.body.data.enrollmentStatus).toBe('LEFT');
    expect(reactivated.body.data.enrollmentId).toBe(student.enrollmentId);

    const enrollment = await getPool().query<{ status: string; left_at: Date | null }>(
      'SELECT status, left_at FROM enrollments WHERE id = $1',
      [student.enrollmentId],
    );
    expect(enrollment.rows[0]?.status).toBe('LEFT');
    expect(enrollment.rows[0]?.left_at).not.toBeNull();
  });

  it('keeps old sessions rejected after reactivation until a new login', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000113');
    const oldSession = await login('2025000113', 'StudentPass123');

    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);

    await request(app)
      .post('/api/v1/auth/login')
      .send({ loginId: '2025000113', password: 'StudentPass123' })
      .expect(403);

    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', bearer(oldSession.accessToken))
      .expect(401);
    await refreshWith(oldSession.refreshToken).expect(401);

    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reactivate')
      .set('Authorization', bearer(admin.token))
      .expect(200);

    // Reactivation does not revive the revoked session: both credentials are
    // still rejected before any new login happens.
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', bearer(oldSession.accessToken))
      .expect(401);
    await refreshWith(oldSession.refreshToken).expect(401);

    const newSession = await login('2025000113', 'StudentPass123');
    expect(newSession.user.id).toBe(student.id);
    expect(newSession.user.role).toBe('STUDENT');
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', bearer(newSession.accessToken))
      .expect(200);

    expect(await auditCount('ACCOUNT_DEACTIVATED', student.id)).toBe(1);
    expect(await auditCount('ACCOUNT_REACTIVATED', student.id)).toBe(1);
    const enrollment = await getPool().query<{ count: string }>(
      'SELECT count(*)::text AS count FROM enrollments WHERE student_id = $1',
      [student.id],
    );
    expect(Number(enrollment.rows[0]?.count)).toBe(1);
  });

  it('rejects self-deactivation with two active Admins and still deactivates another Admin', async () => {
    const admin = await adminLogin();
    const otherAdminId = await createUser({
      loginId: '01401400002',
      password: 'AdminPass1234',
      role: 'ADMIN',
    });
    const otherSession = await login('01401400002', 'AdminPass1234');

    const self = await request(app)
      .post('/api/v1/admin/users/' + admin.userId + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(409);
    expect(self.body.error.code).toBe('LAST_ADMIN_PROTECTED');

    const actor = await getPool().query<{ status: string }>(
      'SELECT status FROM users WHERE id = $1',
      [admin.userId],
    );
    expect(actor.rows[0]?.status).toBe('ACTIVE');
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', bearer(admin.token))
      .expect(200);

    await request(app)
      .post('/api/v1/admin/users/' + otherAdminId + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);

    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', bearer(otherSession.accessToken))
      .expect(401);
    await request(app)
      .post('/api/v1/auth/login')
      .send({ loginId: '01401400002', password: 'AdminPass1234' })
      .expect(403);

    // Regression: the last active Admin stays protected after the other Admin
    // has been deactivated.
    const last = await request(app)
      .post('/api/v1/admin/users/' + admin.userId + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(409);
    expect(last.body.error.code).toBe('LAST_ADMIN_PROTECTED');
  });

  it('R2-01 rejects an actor whose session was revoked while the request waited', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000120');
    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);
    const actorSessionId = await latestSessionId(admin.userId);

    const response = await withActorChangedWhileWaiting(
      () =>
        request(app)
          .post('/api/v1/admin/users/' + student.id + '/reactivate')
          .set('Authorization', bearer(admin.token))
          .then((res) => res),
      async () => {
        await getPool().query(
          'UPDATE auth_sessions SET is_active = false, revoked_at = now() WHERE id = $1',
          [actorSessionId],
        );
      },
    );

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('SESSION_REVOKED');
    await expectAccountStatus(student.id, 'INACTIVE');
    expect(await auditCount('ACCOUNT_REACTIVATED', student.id)).toBe(0);
  });

  it('R2-01 rejects an actor deactivated while the request waited', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000121');
    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);

    const response = await withActorChangedWhileWaiting(
      () =>
        request(app)
          .post('/api/v1/admin/users/' + student.id + '/reactivate')
          .set('Authorization', bearer(admin.token))
          .then((res) => res),
      async () => {
        await getPool().query("UPDATE users SET status = 'INACTIVE' WHERE id = $1", [
          admin.userId,
        ]);
      },
    );

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('SESSION_REVOKED');
    await expectAccountStatus(student.id, 'INACTIVE');
    expect(await auditCount('ACCOUNT_REACTIVATED', student.id)).toBe(0);
  });

  it('R2-01 rejects an actor demoted while the request waited', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000122');
    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);

    const response = await withActorChangedWhileWaiting(
      () =>
        request(app)
          .post('/api/v1/admin/users/' + student.id + '/reactivate')
          .set('Authorization', bearer(admin.token))
          .then((res) => res),
      async () => {
        await getPool().query("UPDATE users SET role = 'STUDENT' WHERE id = $1", [
          admin.userId,
        ]);
      },
    );

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('FORBIDDEN');
    await expectAccountStatus(student.id, 'INACTIVE');
    expect(await auditCount('ACCOUNT_REACTIVATED', student.id)).toBe(0);
  });

  it('R2-01 rejects an actor who entered the password gate while the request waited', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000123');
    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);

    const response = await withActorChangedWhileWaiting(
      () =>
        request(app)
          .post('/api/v1/admin/users/' + student.id + '/reactivate')
          .set('Authorization', bearer(admin.token))
          .then((res) => res),
      async () => {
        await getPool().query(
          'UPDATE users SET must_change_password = true WHERE id = $1',
          [admin.userId],
        );
      },
    );

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    await expectAccountStatus(student.id, 'INACTIVE');
    expect(await auditCount('ACCOUNT_REACTIVATED', student.id)).toBe(0);
  });

  it('R2-01 rejects an actor whose session expired while the request waited', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000124');
    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);
    const actorSessionId = await latestSessionId(admin.userId);

    const response = await withActorChangedWhileWaiting(
      () =>
        request(app)
          .post('/api/v1/admin/users/' + student.id + '/reactivate')
          .set('Authorization', bearer(admin.token))
          .then((res) => res),
      async () => {
        await getPool().query(
          "UPDATE auth_sessions SET expires_at = created_at + interval '1 millisecond' WHERE id = $1",
          [actorSessionId],
        );
      },
    );

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('SESSION_EXPIRED');
    await expectAccountStatus(student.id, 'INACTIVE');
    expect(await auditCount('ACCOUNT_REACTIVATED', student.id)).toBe(0);
  });

  it('R3-02 rejects an actor whose session idle TTL elapsed while the request waited', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000128');
    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);
    const actorSessionId = await latestSessionId(admin.userId);

    const response = await withActorChangedWhileWaiting(
      () =>
        request(app)
          .post('/api/v1/admin/users/' + student.id + '/reactivate')
          .set('Authorization', bearer(admin.token))
          .then((res) => res),
      async () => {
        // Absolute expiry stays in the future; only the idle clock crosses
        // the default 8h limit while the request is queued.
        await getPool().query(
          "UPDATE auth_sessions SET last_seen_at = now() - interval '9 hours' WHERE id = $1",
          [actorSessionId],
        );
      },
    );

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('SESSION_EXPIRED');
    await expectAccountStatus(student.id, 'INACTIVE');
    expect(await auditCount('ACCOUNT_REACTIVATED', student.id)).toBe(0);
  });

  it('R3-01 serialises a password reset with another Admin mutation', async () => {
    const admin = await adminLogin();
    const resetTarget = await createStudentViaApi(admin.token, '2025000129');
    const deactivateTarget = await createStudentViaApi(admin.token, '2025000130');

    const blocker = await getPool().connect();
    const blockerPid = (
      await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    ).rows[0]!.pid;
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock($1)', [
      ADMIN_ACCOUNT_MUTATION_LOCK_ID,
    ]);

    let resetPending: Promise<import('supertest').Response> | undefined;
    let deactivatePending: Promise<import('supertest').Response> | undefined;
    let setupFailure: unknown;
    try {
      // `.then` starts the supertest request; without it the Test object is
      // only a description and never reaches the server.
      resetPending = request(app)
        .post('/api/v1/admin/users/' + resetTarget.id + '/reset-password')
        .set('Authorization', bearer(admin.token))
        .send({ temporaryPassword: 'StudentPass456' })
        .then((res) => res);
      deactivatePending = request(app)
        .post('/api/v1/admin/users/' + deactivateTarget.id + '/deactivate')
        .set('Authorization', bearer(admin.token))
        .then((res) => res);

      // Both paths must queue on the same advisory key. If resetPassword
      // skipped it, it would finish while the external lock is still held and
      // this helper would never observe two waiters.
      await waitForAdminMutationWaiters(2, blockerPid);
    } catch (error) {
      setupFailure = error;
    } finally {
      await blocker
        .query(setupFailure === undefined ? 'COMMIT' : 'ROLLBACK')
        .catch(() => undefined);
      blocker.release();
    }

    if (setupFailure !== undefined) throw setupFailure;
    const [resetResponse, deactivateResponse] = await Promise.all([
      resetPending!,
      deactivatePending!,
    ]);
    expect(resetResponse.status).toBe(204);
    expect(deactivateResponse.status).toBe(204);

    expect(await auditCount('PASSWORD_RESET', resetTarget.id)).toBe(1);
    expect(await auditCount('ACCOUNT_DEACTIVATED', deactivateTarget.id)).toBe(1);
    await expectAccountStatus(deactivateTarget.id, 'INACTIVE');
  });

  it('R2-02 serialises two concurrent reactivations into one transition and one audit', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000125');
    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);
    const before = await getPool().query<{ updated_at: Date }>(
      'SELECT updated_at FROM users WHERE id = $1',
      [student.id],
    );

    const [first, second] = await Promise.all([
      request(app)
        .post('/api/v1/admin/users/' + student.id + '/reactivate')
        .set('Authorization', bearer(admin.token)),
      request(app)
        .post('/api/v1/admin/users/' + student.id + '/reactivate')
        .set('Authorization', bearer(admin.token)),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.data.status).toBe('ACTIVE');
    expect(second.body.data.status).toBe('ACTIVE');
    expect(await auditCount('ACCOUNT_REACTIVATED', student.id)).toBe(1);

    const after = await getPool().query<{ updated_at: Date }>(
      'SELECT updated_at FROM users WHERE id = $1',
      [student.id],
    );
    expect(after.rows[0]?.updated_at.getTime()).toBeGreaterThan(
      before.rows[0]!.updated_at.getTime(),
    );
  });

  it('R2-03 revokes the old session before it can be reused after deactivation', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000126');
    const session = await login('2025000126', 'StudentPass123');
    const studentSessionId = await latestSessionId(student.id);

    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);

    // The session row itself is revoked by the deactivation transaction,
    // before either credential is presented again.
    const revoked = await getPool().query<{ is_active: boolean; revoked_at: Date | null }>(
      'SELECT is_active, revoked_at FROM auth_sessions WHERE id = $1',
      [studentSessionId],
    );
    expect(revoked.rows[0]?.is_active).toBe(false);
    expect(revoked.rows[0]?.revoked_at).not.toBeNull();

    // Both credentials are already dead before reactivation is attempted.
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', bearer(session.accessToken))
      .expect(401);
    await refreshWith(session.refreshToken).expect(401);
  });

  it('R2-03 does not rewrite status or add audit on a repeated reactivation', async () => {
    const admin = await adminLogin();
    const student = await createStudentViaApi(admin.token, '2025000127');
    await request(app)
      .post('/api/v1/admin/users/' + student.id + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);

    const first = await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reactivate')
      .set('Authorization', bearer(admin.token))
      .expect(200);
    const firstUpdatedAt = first.body.data.status;

    const afterFirst = await getPool().query<{ xmin: string; updated_at: Date }>(
      'SELECT xmin::text AS xmin, updated_at FROM users WHERE id = $1',
      [student.id],
    );

    const second = await request(app)
      .post('/api/v1/admin/users/' + student.id + '/reactivate')
      .set('Authorization', bearer(admin.token))
      .expect(200);
    expect(firstUpdatedAt).toBe('ACTIVE');
    expect(second.body.data.status).toBe('ACTIVE');

    const afterSecond = await getPool().query<{ xmin: string; updated_at: Date }>(
      'SELECT xmin::text AS xmin, updated_at FROM users WHERE id = $1',
      [student.id],
    );
    // Row version and timestamp both stay put, so idempotency is proven by
    // the write itself rather than by a timing gap.
    expect(afterSecond.rows[0]?.xmin).toBe(afterFirst.rows[0]!.xmin);
    expect(afterSecond.rows[0]?.updated_at.getTime()).toBe(
      afterFirst.rows[0]!.updated_at.getTime(),
    );
    expect(await auditCount('ACCOUNT_REACTIVATED', student.id)).toBe(1);
  });

  it('R2-03 preserves a lecturer teaching assignment across deactivation and reactivation', async () => {
    const admin = await adminLogin();
    const created = await request(app)
      .post('/api/v1/admin/users')
      .set('Authorization', bearer(admin.token))
      .send({
        loginId: '1990010101',
        fullName: 'Dosen Uji',
        role: 'LECTURER',
        temporaryPassword: 'LecturerPass123',
      })
      .expect(201);
    const lecturerId = created.body.data.id as string;
    const assignmentId = created.body.data.teachingAssignmentId as string;
    expect(assignmentId).toBeTruthy();

    await request(app)
      .post('/api/v1/admin/users/' + lecturerId + '/deactivate')
      .set('Authorization', bearer(admin.token))
      .expect(204);
    const reactivated = await request(app)
      .post('/api/v1/admin/users/' + lecturerId + '/reactivate')
      .set('Authorization', bearer(admin.token))
      .expect(200);

    expect(reactivated.body.data.teachingAssignmentId).toBe(assignmentId);
    const assignment = await getPool().query<{ count: string }>(
      'SELECT count(*)::text AS count FROM teaching_assignments WHERE id = $1',
      [assignmentId],
    );
    expect(Number(assignment.rows[0]?.count)).toBe(1);
  });
});
