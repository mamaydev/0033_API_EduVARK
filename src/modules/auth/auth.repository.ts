import type { PoolClient } from 'pg';
import type { UserRole, VarkType } from '../../types/auth';

export interface UserRow {
  id: string;
  login_id: string;
  password_hash: string;
  full_name: string;
  role: UserRole;
  status: 'ACTIVE' | 'INACTIVE';
  must_change_password: boolean;
  /** Preferensi VARK akun; sumber otorisasi setelah revisi alur. */
  vark_type: VarkType | null;
  /**
   * Versi kredensial yang dinaikkan trigger pada perubahan password_hash,
   * role, status, login_id, atau must_change_password. Login/change-password
   * membandingkannya untuk menolak snapshot kredensial yang sudah
   * disuperseded, termasuk perubahan role yang kemudian dikembalikan.
   * Perubahan preferensi VARK sengaja tidak menaikkannya.
   */
  auth_version: string;
}

export interface SessionContextRow {
  session_id: string;
  user_id: string;
  /** Preferensi VARK akun (bukan snapshot sesi) untuk otorisasi. */
  vark_type: VarkType | null;
  last_seen_at: Date;
  expires_at: Date;
  is_active: boolean;
  revoked_at: Date | null;
  refresh_token_hash: string;
  role: UserRole;
  status: 'ACTIVE' | 'INACTIVE';
  must_change_password: boolean;
  login_id: string;
  full_name: string;
}

export async function findUserByLoginId(
  client: PoolClient,
  loginId: string,
): Promise<UserRow | null> {
  const result = await client.query<UserRow>(
    `
      SELECT id, login_id, password_hash, full_name, role, status, must_change_password,
             vark_type, auth_version::text AS auth_version
      FROM users
      WHERE login_id = $1
    `,
    [loginId],
  );
  return result.rows[0] ?? null;
}

export async function findUserById(
  client: PoolClient,
  userId: string,
): Promise<UserRow | null> {
  const result = await client.query<UserRow>(
    `
      SELECT id, login_id, password_hash, full_name, role, status, must_change_password,
             vark_type, auth_version::text AS auth_version
      FROM users
      WHERE id = $1
    `,
    [userId],
  );
  return result.rows[0] ?? null;
}

/**
 * Locks the user row for the remainder of the caller's transaction and
 * returns the current credential state. Login/change-password use this to
 * reject work based on a verification that a concurrent admin reset or role
 * change has already superseded.
 */
export async function findUserByIdForUpdate(
  client: PoolClient,
  userId: string,
): Promise<UserRow | null> {
  const result = await client.query<UserRow>(
    `
      SELECT id, login_id, password_hash, full_name, role, status, must_change_password,
             vark_type, auth_version::text AS auth_version
      FROM users
      WHERE id = $1
      FOR UPDATE
    `,
    [userId],
  );
  return result.rows[0] ?? null;
}

/**
 * Takes the shared row lock that PostgreSQL itself takes for `audit_logs.
 * actor_id` foreign-key checks, but *before* the caller touches
 * `auth_sessions`/`audit_logs`. Logout and VARK selection therefore follow the
 * same `users -> auth_sessions -> audit_logs` lock order as login, password
 * change, reset, and admin mutations, which removes the former cycle.
 */
export async function lockUserForKeyShare(
  client: PoolClient,
  userId: string,
): Promise<boolean> {
  const result = await client.query('SELECT id FROM users WHERE id = $1 FOR KEY SHARE', [
    userId,
  ]);
  return (result.rowCount ?? 0) > 0;
}

export async function findSessionContext(
  client: PoolClient,
  sessionId: string,
): Promise<SessionContextRow | null> {
  const result = await client.query<SessionContextRow>(
    `
      SELECT
        s.id AS session_id,
        s.user_id,
        u.vark_type AS vark_type,
        s.last_seen_at,
        s.expires_at,
        s.is_active,
        s.revoked_at,
        s.refresh_token_hash,
        u.role,
        u.status,
        u.must_change_password,
        u.login_id,
        u.full_name
      FROM auth_sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.id = $1
    `,
    [sessionId],
  );
  return result.rows[0] ?? null;
}

/**
 * Lock and return the session context for an in-flight Admin mutation. The
 * joined user row is deliberately not locked here: callers lock the actor
 * account first so the documented order stays users -> auth_sessions.
 */
export async function findSessionContextForUpdate(
  client: PoolClient,
  sessionId: string,
): Promise<SessionContextRow | null> {
  const result = await client.query<SessionContextRow>(
    `
      SELECT
        s.id AS session_id,
        s.user_id,
        u.vark_type AS vark_type,
        s.last_seen_at,
        s.expires_at,
        s.is_active,
        s.revoked_at,
        s.refresh_token_hash,
        u.role,
        u.status,
        u.must_change_password,
        u.login_id,
        u.full_name
      FROM auth_sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.id = $1
      FOR UPDATE OF s
    `,
    [sessionId],
  );
  return result.rows[0] ?? null;
}

/**
 * Locks and returns the session that currently owns the verified refresh
 * hash. The row lock is the decision point: once it is acquired the caller
 * reads the latest committed row (PostgreSQL re-fetches after a wait), so any
 * TTL decision taken afterwards cannot be based on a pre-wait snapshot.
 *
 * Only the session row is locked (`FOR UPDATE OF s`); the joined user row is
 * read without a lock so refresh adds no session -> account lock edge.
 */
export async function findSessionByRefreshHashForUpdate(
  client: PoolClient,
  refreshHash: string,
): Promise<SessionContextRow | null> {
  const result = await client.query<SessionContextRow>(
    `
      SELECT
        s.id AS session_id,
        s.user_id,
        u.vark_type AS vark_type,
        s.last_seen_at,
        s.expires_at,
        s.is_active,
        s.revoked_at,
        s.refresh_token_hash,
        u.role,
        u.status,
        u.must_change_password,
        u.login_id,
        u.full_name
      FROM auth_sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.refresh_token_hash = $1
      FOR UPDATE OF s
    `,
    [refreshHash],
  );
  return result.rows[0] ?? null;
}

/** Single database time reference taken after the session lock is held. */
export async function currentDatabaseTime(client: PoolClient): Promise<Date> {
  const result = await client.query<{ now: Date }>(
    'SELECT clock_timestamp() AS now',
  );
  return result.rows[0].now;
}

export async function revokeActiveSessions(
  client: PoolClient,
  userId: string,
): Promise<void> {
  await client.query(
    `
      UPDATE auth_sessions
      SET is_active = false, revoked_at = now()
      WHERE user_id = $1 AND is_active = true
    `,
    [userId],
  );
}

export async function createSession(
  client: PoolClient,
  input: {
    id: string;
    userId: string;
    tokenHash: string;
    refreshTokenHash: string;
    /** Snapshot preferensi akun saat sesi dibuat; bukan sumber otorisasi. */
    varkType: VarkType | null;
    expiresAt: Date;
  },
): Promise<void> {
  await client.query(
    `
      INSERT INTO auth_sessions
        (id, user_id, token_hash, refresh_token_hash, vark_type, is_active, created_at, last_seen_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, true, now(), now(), $6)
    `,
    [
      input.id,
      input.userId,
      input.tokenHash,
      input.refreshTokenHash,
      input.varkType,
      input.expiresAt,
    ],
  );
}

/**
 * Rotates a refresh token after the caller has locked the session row and
 * decided the TTL with a single post-lock database timestamp. The update only
 * succeeds while the session is still active and still stores the refresh
 * hash this request verified, so exactly one concurrent request can win and
 * the loser performs no write at all.
 *
 * No TTL clock expression is evaluated here: the decision was already made
 * under the row lock, using the time reference passed in `at`. This avoids
 * relying on when PostgreSQL evaluates a volatile predicate relative to a
 * row-lock wait.
 */
export async function rotateSessionTokens(
  client: PoolClient,
  input: {
    sessionId: string;
    expectedRefreshHash: string;
    tokenHash: string;
    refreshTokenHash: string;
    at: Date;
  },
): Promise<boolean> {
  const result = await client.query(
    `
      UPDATE auth_sessions
      SET token_hash = $3,
          refresh_token_hash = $4,
          last_seen_at = GREATEST(last_seen_at, $5::timestamptz)
      WHERE id = $1
        AND refresh_token_hash = $2
        AND is_active = true
        AND revoked_at IS NULL
      RETURNING id
    `,
    [
      input.sessionId,
      input.expectedRefreshHash,
      input.tokenHash,
      input.refreshTokenHash,
      input.at,
    ],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function touchSession(
  client: PoolClient,
  sessionId: string,
): Promise<void> {
  await client.query(
    'UPDATE auth_sessions SET last_seen_at = GREATEST(last_seen_at, clock_timestamp()) WHERE id = $1',
    [sessionId],
  );
}

export async function revokeSession(
  client: PoolClient,
  sessionId: string,
): Promise<void> {
  await client.query(
    `
      UPDATE auth_sessions
      SET is_active = false, revoked_at = now()
      WHERE id = $1 AND is_active = true
    `,
    [sessionId],
  );
}

/**
 * Conditional revocations used by the refresh loser. Each one re-checks the
 * still-expected refresh credential and the *current* TTL state inside the
 * same SQL statement, so a request that lost the rotation race can never
 * revoke a session whose hash/activity was already moved by the winner.
 * Returns true only when this statement really revoked the session.
 */
export async function revokeSessionIfExpired(
  client: PoolClient,
  sessionId: string,
  expectedRefreshHash: string,
): Promise<boolean> {
  const result = await client.query(
    `
      UPDATE auth_sessions
      SET is_active = false, revoked_at = clock_timestamp()
      WHERE id = $1
        AND refresh_token_hash = $2
        AND is_active = true
        AND revoked_at IS NULL
        AND expires_at <= clock_timestamp()
      RETURNING id
    `,
    [sessionId, expectedRefreshHash],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function revokeSessionIfIdle(
  client: PoolClient,
  sessionId: string,
  expectedRefreshHash: string,
  idleMs: number,
): Promise<boolean> {
  const result = await client.query(
    `
      UPDATE auth_sessions
      SET is_active = false, revoked_at = clock_timestamp()
      WHERE id = $1
        AND refresh_token_hash = $2
        AND is_active = true
        AND revoked_at IS NULL
        AND expires_at > clock_timestamp()
        AND last_seen_at < clock_timestamp() - ($3::double precision * interval '1 millisecond')
      RETURNING id
    `,
    [sessionId, expectedRefreshHash, idleMs],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function revokeSessionIfActiveByHash(
  client: PoolClient,
  sessionId: string,
  expectedRefreshHash: string,
): Promise<boolean> {
  const result = await client.query(
    `
      UPDATE auth_sessions
      SET is_active = false, revoked_at = clock_timestamp()
      WHERE id = $1
        AND refresh_token_hash = $2
        AND is_active = true
      RETURNING id
    `,
    [sessionId, expectedRefreshHash],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * Revokes a session that was found expired/idle while its row was locked by
 * this transaction. Requires the stored refresh credential to still be the
 * one verified by this request, so it cannot revoke a session rotated by
 * someone else. `revoked_at` uses the same post-lock time reference as the
 * TTL decision.
 */
export async function revokeSessionAt(
  client: PoolClient,
  sessionId: string,
  expectedRefreshHash: string,
  at: Date,
): Promise<boolean> {
  const result = await client.query(
    `
      UPDATE auth_sessions
      SET is_active = false, revoked_at = $3::timestamptz
      WHERE id = $1
        AND refresh_token_hash = $2
        AND is_active = true
        AND revoked_at IS NULL
      RETURNING id
    `,
    [sessionId, expectedRefreshHash, at],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function revokeAllSessions(
  client: PoolClient,
  userId: string,
): Promise<void> {
  await client.query(
    `
      UPDATE auth_sessions
      SET is_active = false, revoked_at = now()
      WHERE user_id = $1 AND is_active = true
    `,
    [userId],
  );
}

/**
 * Menyimpan preferensi VARK pada akun. Idempoten: pemanggilan dengan nilai
 * yang sama tetap berhasil tanpa mengubah baris. Pemanggil sudah memegang lock
 * baris pengguna dan memvalidasi role/status di transaksi yang sama.
 */
export async function setUserVark(
  client: PoolClient,
  userId: string,
  vark: VarkType,
): Promise<boolean> {
  const result = await client.query(
    `
      UPDATE users
      SET vark_type = $2, updated_at = now()
      WHERE id = $1
        AND role = 'STUDENT'
        AND vark_type IS DISTINCT FROM $2
      RETURNING id
    `,
    [userId, vark],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function updatePassword(
  client: PoolClient,
  userId: string,
  passwordHash: string,
): Promise<void> {
  await client.query(
    `
      UPDATE users
      SET password_hash = $2, must_change_password = false, updated_at = now()
      WHERE id = $1
    `,
    [userId, passwordHash],
  );
}
