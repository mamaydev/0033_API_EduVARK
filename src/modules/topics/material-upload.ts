import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import { getEnv } from '../../config/env';
import { logger } from '../../lib/logger';

// Bound temporary storage per process. Waiting requests retain socket
// backpressure until a slot is available, including for file replacements.
const MAX_UPLOADS = 4;
let active = 0;
const waiting = new Set<() => void>();

async function acquire(res: Response): Promise<boolean> {
  if (active < MAX_UPLOADS) {
    active++;
    return true;
  }
  return new Promise((resolve) => {
    const cancel = () => {
      waiting.delete(start);
      resolve(false);
    };
    const start = () => {
      res.off('close', cancel);
      resolve(true);
    };
    waiting.add(start);
    res.once('close', cancel);
  });
}

function parseUpload(req: Request, res: Response, directory: string): Promise<void> {
  const parse = multer({
    // mkdtemp already created the directory. A string destination makes
    // Multer repeat that work synchronously on the event loop.
    storage: multer.diskStorage({ destination: (_req, _file, done) => done(null, directory) }),
    limits: { fileSize: getEnv().MAX_UPLOAD_BYTES, files: 1, fields: 2, parts: 4 },
  }).single('file');
  return new Promise((resolve, reject) => {
    parse(req, res, (error) => error ? reject(error) : resolve());
  });
}

export function withMaterialUpload(handler: RequestHandler): RequestHandler {
  return async (req, res, next) => {
    if (res.destroyed || !(await acquire(res))) return;
    let directory: string | undefined;
    try {
      if (res.destroyed) return;
      directory = await mkdtemp(join(tmpdir(), 'eduvark-upload-'));
      if (res.destroyed) return;
      await parseUpload(req, res, directory);
      if (!res.destroyed) await handler(req, res, next);
    } finally {
      if (directory) {
        await rm(directory, { recursive: true, force: true }).catch(() => {
          logger.warn({ requestId: req.requestId }, 'Gagal membersihkan berkas unggahan sementara');
        });
      }
      const first = waiting.values().next().value;
      if (first) {
        waiting.delete(first);
        first();
      } else {
        active--;
      }
    }
  };
}
