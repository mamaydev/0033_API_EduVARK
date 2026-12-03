import { randomUUID } from 'node:crypto';
import { getPool } from '../../db/client';
import { forbidden, unauthorized, unprocessable } from '../../lib/errors';
import { parseDurationMs, parseDurationSeconds } from '../../lib/duration';
import { isValidLoginIdForRole } from '../../lib/login-id';
import { writeAudit } from '../../lib/audit';
import {
  assertLoginAllowed,
  clearLoginFailures,
  MAX_IDENTIFIER_FAILURES,
  MAX_IP_FAILURES,
  recordLoginFailure,
} from '../../lib/login-throttle';
import { assertStrongPassword, hashPassword, verifyPassword } from '../../lib/password';
import {
  generateRefreshToken,
  hashToken,
  signAccessToken,
} from '../../lib/tokens';
import type { UserRole, VarkType } from '../../types/auth';
import * as repo from './auth.repository';
import { decideSessionTtl } from './session-ttl';

function sessionAbsoluteMs(): number {
  return parseDurationMs(process.env.SESSION_ABSOLUTE_TTL, '12h');
}

function sessionIdleMs(): number {
  return parseDurationMs(process.env.SESSION_IDLE_TTL, '8h');
}

function accessTokenSeconds(): number {
  return parseDurationSeconds(process.env.ACCESS_TOKEN_TTL, '15m');
}

export interface UserResponse {
  id: string;
  loginId: string;
  fullName: string;
  role: UserRole;
  status: 'ACTIVE' | 'INACTIVE';
  mustChangePassword: boolean;
  activeVark: VarkType | null;
}

export interface LoginResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: UserResponse;
  varkRequired: boolean;
  activeVark: VarkType | null;
}

export interface TokenPairResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

function toUserResponse(
  user: repo.UserRow,
  activeVark: VarkType | null,
): UserResponse {
  return {
    id: user.id,
    loginId: user.login_id,
    fullName: user.full_name,
    role: user.role,
    status: user.status,
    mustChangePassword: user.must_change_password,
    activeVark,
  };
}

export async function login(
  input: { loginId: string; password: string },
  ip: string,
): Promise<LoginResponse> {
  const identifierKey = 'id:' + input.loginId.trim().toLowerCase();
  const ipKey = 'ip:' + ip;
  assertLoginAllowed(identifierKey, MAX_IDENTIFIER_FAILURES);
  assertLoginAllowed(ipKey, MAX_IP_FAILURES);

  const client = await getPool().connect();
  try {
    const user = await repo.findUserByLoginId(client, input.loginId);
    const valid = user
      ? await verifyPassword(user.password_hash, input.password)
      : false;

    if (!user || !valid) {
      recordLoginFailure(identifierKey);
      recordLoginFailure(ipKey);
      throw unauthorized(
        'INVALID_CREDENTIALS',
        'NIM/NIP/NIDN atau password tidak valid.',
      );
    }

    // Every role signs in with a 10–11 digit ASCII identifier: students use
    // NIM, lecturers use NIDN, and admins use the system-issued 014014XXXXX
    // pattern. The legacy `admin` username (FR-036) is retired.
    if (!isValidLoginIdForRole(user.role, input.loginId)) {
      recordLoginFailure(identifierKey);
      recordLoginFailure(ipKey);
      throw unauthorized(
        'INVALID_CREDENTIALS',
        'NIM/NIP/NIDN atau password tidak valid.',
      );
    }

    if (user.status !== 'ACTIVE') {
      throw forbidden('ACCOUNT_INACTIVE', 'Akun tidak aktif.');
    }

    clearLoginFailures(identifierKey);
    clearLoginFailures(ipKey);

    const sessionId = randomUUID();
    const expiresAt = new Date(Date.now() + sessionAbsoluteMs());

    await client.query('BEGIN');
    try {
      // Argon2 runs before the lock so a slow hash never blocks the user row.
      // The lock + snapshot re-check then guarantee that a reset or role
      // change that committed during verification cannot be bypassed by a
      // session minted from the pre-change credential state.
      const current = await repo.findUserByIdForUpdate(client, user.id);
      if (
        !current ||
        current.password_hash !== user.password_hash ||
        current.role !== user.role ||
        current.status !== user.status ||
        current.login_id !== user.login_id ||
        // `auth_version` catches credential mutation history even when a
        // role/loginId change was reverted to the original value before this
        // lock was acquired, without treating a VARK-only write as a
        // credential change.
        current.auth_version !== user.auth_version
      ) {
        throw unauthorized(
          'INVALID_CREDENTIALS',
          'NIM/NIP/NIDN atau password salah.',
        );
      }

      const accessToken = signAccessToken({
        userId: current.id,
        sessionId,
        role: current.role,
      });
      const refreshToken = generateRefreshToken();

      await repo.revokeActiveSessions(client, current.id);
      await repo.createSession(client, {
        id: sessionId,
        userId: current.id,
        tokenHash: hashToken(accessToken),
        refreshTokenHash: hashToken(refreshToken),
        // Snapshot untuk sejarah/audit; otorisasi membaca users.vark_type.
        varkType: current.vark_type,
        expiresAt,
      });
      await writeAudit(client, {
        actorId: current.id,
        action: 'LOGIN_SUCCEEDED',
        entity: 'USER',
        entityId: current.id,
        metadata: { ip },
      });
      await client.query('COMMIT');

      return {
        accessToken,
        refreshToken,
        expiresIn: accessTokenSeconds(),
        user: toUserResponse(current, current.vark_type),
        // VARK hanya wajib sampai mahasiswa memilihnya sekali pada akun.
        varkRequired:
          current.role === 'STUDENT' && current.vark_type === null,
        activeVark: current.vark_type,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    client.release();
  }
}

export async function refresh(refreshToken: string): Promise<TokenPairResponse> {
  const client = await getPool().connect();
  try {
    const expectedRefreshHash = hashToken(refreshToken);
    const idleMs = sessionIdleMs();
    let accessToken: string;
    let newRefreshToken: string;

    await client.query('BEGIN');
    try {
      // The lookup locks the session row, so the row it returns is the latest
      // committed version even when this request had to wait behind another
      // refresh/logout. The TTL decision is therefore always taken after the
      // lock is held, never on a pre-wait snapshot.
      const session = await repo.findSessionByRefreshHashForUpdate(
        client,
        expectedRefreshHash,
      );

      if (!session || !session.is_active || session.revoked_at !== null) {
        throw unauthorized('REFRESH_INVALID', 'Refresh token tidak valid.');
      }

      if (session.status !== 'ACTIVE') {
        await repo.revokeSessionAt(
          client,
          session.session_id,
          expectedRefreshHash,
          await repo.currentDatabaseTime(client),
        );
        await client.query('COMMIT');
        throw forbidden('ACCOUNT_INACTIVE', 'Akun tidak aktif.');
      }

      // Single database time reference taken after the row lock. Both the TTL
      // decision and the timestamps of any legitimate revocation/rotation use
      // this value, so a request that waited cannot decide on a stale clock.
      const decidedAt = await repo.currentDatabaseTime(client);
      const ttl = decideSessionTtl(
        session.expires_at,
        session.last_seen_at,
        decidedAt,
        idleMs,
      );

      if (ttl !== 'VALID') {
        // Revoke only while this request's verified credential is still the
        // stored one; a session already rotated by a winner is never matched
        // here, so an expired loser cannot revoke a live session.
        const revoked = await repo.revokeSessionAt(
          client,
          session.session_id,
          expectedRefreshHash,
          decidedAt,
        );
        await client.query('COMMIT');
        if (revoked) {
          throw unauthorized(
            'SESSION_EXPIRED',
            ttl === 'ABSOLUTE_EXPIRED'
              ? 'Sesi sudah berakhir. Silakan login ulang.'
              : 'Sesi tidak aktif terlalu lama.',
          );
        }
        throw unauthorized('REFRESH_INVALID', 'Refresh token tidak valid.');
      }

      accessToken = signAccessToken({
        userId: session.user_id,
        sessionId: session.session_id,
        role: session.role,
      });
      newRefreshToken = generateRefreshToken();

      // Compare-and-swap on the refresh hash while the row is locked. Exactly
      // one concurrent request wins; the loser writes no token hash, no
      // `last_seen_at`, and no revocation. The absolute `expires_at` is never
      // extended and `last_seen_at` only moves forward via GREATEST.
      const rotated = await repo.rotateSessionTokens(client, {
        sessionId: session.session_id,
        expectedRefreshHash,
        tokenHash: hashToken(accessToken),
        refreshTokenHash: hashToken(newRefreshToken),
        at: decidedAt,
      });

      if (!rotated) {
        // Defensive: the row lock means the stored credential cannot change
        // under us, so a miss means this credential is no longer current.
        await client.query('ROLLBACK');
        throw unauthorized('REFRESH_INVALID', 'Refresh token tidak valid.');
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }

    return {
      accessToken,
      refreshToken: newRefreshToken,
      expiresIn: accessTokenSeconds(),
    };
  } finally {
    client.release();
  }
}

export async function logout(
  userId: string,
  sessionId: string,
): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    try {
      // Keep the global lock order users -> auth_sessions -> audit_logs.
      // This shared lock is the same one the audit_logs.actor_id FK would
      // take, but acquiring it before the session update prevents the former
      // session-then-user deadlock cycle with login/change-password.
      await repo.lockUserForKeyShare(client, userId);
      await repo.revokeSession(client, sessionId);
      await writeAudit(client, {
        actorId: userId,
        action: 'LOGOUT',
        entity: 'AUTH_SESSION',
        entityId: sessionId,
        metadata: {},
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    client.release();
  }
}

export async function me(userId: string, sessionId: string): Promise<UserResponse> {
  const client = await getPool().connect();
  try {
    const user = await repo.findUserById(client, userId);
    const session = await repo.findSessionContext(client, sessionId);
    if (!user || !session) {
      throw unauthorized('SESSION_INVALID', 'Sesi tidak ditemukan.');
    }
    return toUserResponse(user, user.vark_type);
  } finally {
    client.release();
  }
}

export async function changePassword(
  userId: string,
  input: { currentPassword: string; newPassword: string; confirmPassword: string },
): Promise<void> {
  const client = await getPool().connect();
  try {
    const user = await repo.findUserById(client, userId);
    if (!user) {
      throw unauthorized('SESSION_INVALID', 'Pengguna tidak ditemukan.');
    }

    const valid = await verifyPassword(user.password_hash, input.currentPassword);
    if (!valid) {
      throw unprocessable('INVALID_PASSWORD', 'Password saat ini tidak sesuai.');
    }

    if (input.newPassword !== input.confirmPassword) {
      throw unprocessable(
        'PASSWORD_CONFIRMATION_MISMATCH',
        'Konfirmasi password baru tidak sama.',
      );
    }

    if (await verifyPassword(user.password_hash, input.newPassword)) {
      throw unprocessable(
        'PASSWORD_REUSED',
        'Password baru harus berbeda dari password saat ini.',
      );
    }

    assertStrongPassword(input.newPassword);

    const passwordHash = await hashPassword(input.newPassword);

    await client.query('BEGIN');
    try {
      // The old password was verified against a snapshot read before the
      // hash work started. Re-read under a row lock so an admin reset that
      // committed in between wins: this request must not overwrite the reset
      // credential or clear its must-change flag.
      const current = await repo.findUserByIdForUpdate(client, userId);
      if (
        !current ||
        current.password_hash !== user.password_hash ||
        // Also reject a self-change whose verified snapshot was superseded by
        // any account mutation (reset, role change that was later reverted,
        // etc.), so the reset credential and must-change flag survive.
        current.auth_version !== user.auth_version
      ) {
        throw unprocessable('INVALID_PASSWORD', 'Password saat ini tidak sesuai.');
      }

      await repo.updatePassword(client, userId, passwordHash);
      await repo.revokeAllSessions(client, userId);
      await writeAudit(client, {
        actorId: userId,
        action: 'PASSWORD_CHANGED',
        entity: 'USER',
        entityId: userId,
        metadata: {},
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    client.release();
  }
}

/**
 * Menyimpan preferensi VARK pada akun mahasiswa.
 *
 * Pilihan pertama dan perubahan dari tab Akun memakai jalur yang sama:
 * idempoten, hanya untuk STUDENT, dan menulis audit yang membedakan
 * `VARK_SELECTED` (belum pernah ada) dari `VARK_UPDATED` (mengganti nilai).
 * Otorisasi permintaan berikutnya membaca `users.vark_type`, sehingga
 * perubahan langsung berlaku tanpa menunggu sesi baru.
 */
export async function setVarkPreference(
  userId: string,
  sessionId: string,
  vark: VarkType,
): Promise<VarkType> {
  const client = await getPool().connect();
  try {
    const session = await repo.findSessionContext(client, sessionId);
    if (!session || session.user_id !== userId) {
      throw unauthorized('SESSION_INVALID', 'Sesi tidak ditemukan.');
    }
    if (session.role !== 'STUDENT') {
      throw forbidden('FORBIDDEN', 'Hanya mahasiswa yang memilih VARK.');
    }

    await client.query('BEGIN');
    try {
      // Lock the user row so a concurrent role change/reset cannot commit
      // between the role decision and the preference write. Lock order stays
      // users -> audit_logs, consistent with login/logout/change-password.
      const current = await repo.findUserByIdForUpdate(client, userId);
      if (!current || current.role !== 'STUDENT') {
        throw forbidden('FORBIDDEN', 'Hanya mahasiswa yang memilih VARK.');
      }
      if (current.status !== 'ACTIVE') {
        throw forbidden('ACCOUNT_INACTIVE', 'Akun tidak aktif.');
      }

      const previous = current.vark_type;
      if (previous !== vark) {
        await repo.setUserVark(client, userId, vark);
        await writeAudit(client, {
          actorId: userId,
          action: previous === null ? 'VARK_SELECTED' : 'VARK_UPDATED',
          entity: 'USER',
          entityId: userId,
          metadata: { previousVark: previous, vark },
        });
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }

    return vark;
  } finally {
    client.release();
  }
}
