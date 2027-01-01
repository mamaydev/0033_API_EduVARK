import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('replays the same fixed-length file for a transient PUT failure only', async () => {
  const payload = Buffer.alloc(256 * 1024 + 13, 0x61);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(payload));
  const file = join(process.env.LOCAL_STORAGE_DIR!, 'source');
  await writeFile(file, payload);
  const attempts: Array<{ path: string; length?: string; checksum?: string; identical: boolean }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    attempts.push({
      path: req.url!.split('?')[0]!,
      length: req.headers['content-length'],
      checksum: req.headers['x-amz-checksum-crc32'] as string,
      identical: Buffer.concat(chunks).equals(payload),
    });
    if (attempts.length === 2) {
      res.writeHead(200).end();
    } else {
      const transient = attempts.length === 1;
      res.writeHead(transient ? 503 : 403, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>' + (transient ? 'ServiceUnavailable' : 'AccessDenied') + '</Code></Error>');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Local HTTP listener unavailable');
    vi.stubEnv('DATABASE_URL', 'unused');
    vi.stubEnv('R2_ENDPOINT', 'http://127.0.0.1:' + address.port);
    vi.stubEnv('R2_BUCKET', 'local-test');
    vi.stubEnv('R2_ACCESS_KEY_ID', randomUUID());
    vi.stubEnv('R2_SECRET_ACCESS_KEY', randomUUID());
    vi.stubEnv('AWS_MAX_ATTEMPTS', '2');
    const { putObject } = await vi.importActual<typeof import('../../src/lib/storage')>(
      '../../src/lib/storage',
    );
    const send = () => putObject('materials/test.pdf', { path: file, size: payload.length }, 'application/pdf');
    await send();
    await expect(send()).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE', statusCode: 502 });
    const expected = {
      path: '/local-test/materials/test.pdf',
      length: String(payload.length),
      checksum: checksum.toString('base64'),
      identical: true,
    };
    expect(attempts).toEqual([expected, expected, expected]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
