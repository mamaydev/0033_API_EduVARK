import type { RequestHandler } from 'express';
import { getPool } from '../db/client';
import { AppError } from '../lib/errors';
import { verifyAccessToken } from '../lib/tokens';
import type { UserRole } from '../types/auth';
import * as authRepo from '../modules/auth/auth.repository';
import { parseDurationMs } from '../lib/duration';

export const authenticate: RequestHandler = async (req, res, next) => {
  try {
    const header = req.header('authorization');
    if (!header?.startsWith('Bearer ')) {
      throw new AppError('UNAUTHENTICATED', 401, 'Token akses diperlukan.');
    }

    const token = header.slice('Bearer '.length).trim();
    const payload = verifyAccessToken(token);

    const client = await getPool().connect();
    try {
      const idleMs = parseDurationMs(process.env.SESSION_IDLE_TTL, '8h');
      let session = await authRepo.findSessionContext(client, payload.sessionId);

      if (!session || session.user_id !== payload.userId) {
        throw new AppError('SESSION_INVALID', 401, 'Sesi tidak valid.');
      }

      // Re-validation loop: a concurrent refresh may rotate the hash or move
      // `last_seen_at` after our read. Revocation is therefore conditional on
      // the refresh credential we actually observed still being current; if
      // that condition fails we re-read and decide from the fresh state
      // instead of revoking a session another request just refreshed.
      let valid = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (!session.is_active || session.revoked_at !== null) {
          throw new AppError('SESSION_REVOKED', 401, 'Sesi sudah dicabut.');
        }

        if (session.status !== 'ACTIVE') {
          await authRepo.revokeSessionIfActiveByHash(
            client,
            session.session_id,
            session.refresh_token_hash,
          );
          throw new AppError('SESSION_REVOKED', 401, 'Akun tidak aktif.');
        }

        const now = Date.now();
        const absoluteExpired = new Date(session.expires_at).getTime() <= now;
        const idleExpired =
          now - new Date(session.last_seen_at).getTime() > idleMs;

        if (!absoluteExpired && !idleExpired) {
          valid = true;
          break;
        }

        const revoked = absoluteExpired
          ? await authRepo.revokeSessionIfExpired(
              client,
              session.session_id,
              session.refresh_token_hash,
            )
          : await authRepo.revokeSessionIfIdle(
              client,
              session.session_id,
              session.refresh_token_hash,
              idleMs,
            );

        if (revoked) {
          throw new AppError(
            'SESSION_EXPIRED',
            401,
            absoluteExpired
              ? 'Sesi sudah berakhir.'
              : 'Sesi tidak aktif terlalu lama.',
          );
        }

        const fresh = await authRepo.findSessionContext(
          client,
          payload.sessionId,
        );
        if (!fresh || fresh.user_id !== payload.userId) {
          throw new AppError('SESSION_INVALID', 401, 'Sesi tidak valid.');
        }
        session = fresh;
      }

      if (!valid) {
        throw new AppError('SESSION_EXPIRED', 401, 'Sesi sudah berakhir.');
      }

      await authRepo.touchSession(client, session.session_id);

      req.auth = {
        userId: session.user_id,
        sessionId: session.session_id,
        role: session.role,
        varkType: session.vark_type,
        mustChangePassword: session.must_change_password,
        loginId: session.login_id,
        fullName: session.full_name,
      };

      next();
    } finally {
      client.release();
    }
  } catch (error) {
    next(error);
  }
};

export function requireRole(...roles: UserRole[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) {
      next(new AppError('UNAUTHENTICATED', 401, 'Token akses diperlukan.'));
      return;
    }
    if (!roles.includes(req.auth.role)) {
      next(new AppError('FORBIDDEN', 403, 'Anda tidak berwenang untuk aksi ini.'));
      return;
    }
    next();
  };
}

export const requirePasswordChanged: RequestHandler = (req, _res, next) => {
  if (req.auth?.mustChangePassword) {
    next(
      new AppError(
        'PASSWORD_CHANGE_REQUIRED',
        403,
        'Ganti password terlebih dahulu sebelum melanjutkan.',
      ),
    );
    return;
  }
  next();
};

export const requireVark: RequestHandler = (req, _res, next) => {
  if (!req.auth) {
    next(new AppError('UNAUTHENTICATED', 401, 'Token akses diperlukan.'));
    return;
  }
  if (req.auth.role === 'STUDENT' && req.auth.varkType === null) {
    next(new AppError('VARK_REQUIRED', 428, 'Pilih VARK terlebih dahulu.'));
    return;
  }
  next();
};
