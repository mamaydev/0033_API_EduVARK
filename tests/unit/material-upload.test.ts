import { mkdtemp, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import express, { type RequestHandler, type Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { unprocessable } from '../../src/lib/errors';
import { errorHandler } from '../../src/middleware/error-handler';
import { withMaterialUpload } from '../../src/modules/topics/material-upload';

const pdf = Buffer.from('%PDF-1.7');
let staging: string;

beforeEach(async () => {
  staging = await mkdtemp(join(process.env.LOCAL_STORAGE_DIR!, 'staging-'));
  vi.stubEnv('TMPDIR', staging);
  vi.stubEnv('DATABASE_URL', 'unused');
  vi.stubEnv('MAX_UPLOAD_BYTES', String(pdf.length));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it('shares four slots across create and replace, skipping a disconnected waiter', async () => {
  const app = express();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const handled: string[] = [];
  const waiting = new Map<string, Response>();
  const hold: RequestHandler = async (req, res) => {
    handled.push(req.path);
    await gate;
    res.sendStatus(204);
  };
  app.post('/create', withMaterialUpload(hold));
  app.post('/replace/:id', (req, res, next) => {
    waiting.set(req.path, res);
    next();
  }, withMaterialUpload(hold));
  const upload = async (path: string) =>
    (await request(app).post(path).attach('file', pdf, 'a.pdf').timeout(3000)).status;

  const pending = Array.from({ length: 4 }, () => upload('/create'));
  try {
    await vi.waitFor(() => expect(handled).toHaveLength(4));
    const cancelled = upload('/replace/cancel').catch((error: NodeJS.ErrnoException) => error.code);
    await vi.waitFor(() => expect(waiting.has('/replace/cancel')).toBe(true));
    pending.push(upload('/replace/next'));
    await vi.waitFor(() => expect(waiting.has('/replace/next')).toBe(true));
    expect(await readdir(staging)).toHaveLength(4);
    expect(handled).toEqual(Array(4).fill('/create'));
    waiting.get('/replace/cancel')!.destroy();
    expect(await cancelled).toBe('ECONNRESET');
  } finally {
    release();
    await Promise.allSettled(pending);
  }
  expect(await Promise.all(pending)).toEqual(Array(5).fill(204));
  expect(handled).toEqual([...Array(4).fill('/create'), '/replace/next']);
  await vi.waitFor(async () => expect(await readdir(staging)).toEqual([]));
});

it('removes staged files and releases slots after parser and handler failures', async () => {
  const app = express();
  app.post('/file', withMaterialUpload((req, res) => {
    if (req.body.reject) throw unprocessable('INVALID_FILE_TYPE', 'File ditolak.');
    res.sendStatus(204);
  }));
  app.use(errorHandler);
  const post = () => request(app).post('/file').timeout(3000);
  // Leaking even one slot per failure would prevent the final upload.
  for (let i = 0; i < 4; i++) {
    const large = await post().attach('file', Buffer.alloc(pdf.length + 1), 'a.pdf').expect(413);
    expect(large.body.error.code).toBe('FILE_TOO_LARGE');
    const invalid = await post().field('reject', '1').attach('file', pdf, 'a.pdf').expect(422);
    expect(invalid.body.error.code).toBe('INVALID_FILE_TYPE');
  }
  await post().attach('file', pdf, 'a.pdf').expect(204);
  await vi.waitFor(async () => expect(await readdir(staging)).toEqual([]));
});
