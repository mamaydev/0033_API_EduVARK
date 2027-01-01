import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, get, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, loginAs } from '../helpers/api';
import { closeDb, createClass, createUser, resetDb } from '../helpers/db';
import { createTeachingAssignment, createTopic } from '../helpers/fixtures';
import { getPool } from '../../src/db/client';
import { createApp } from '../../src/app';

// Exercise the normal AWS SDK and HTTP handlers, using only a loopback object server.
describe.runIf(process.env.DATABASE_URL)('private file download via object storage', () => {
  const payload = Buffer.from('%PDF-1.7 content');
  const calls: string[] = [];
  let missing = false;
  let chunked = false;
  let hold: ((res: ServerResponse) => void) | undefined;
  const storage = createServer((req, res) => {
    calls.push(req.method!);
    if (hold) {
      hold(res);
      return;
    }
    if (missing) {
      res.writeHead(404).end('<Error><Code>NoSuchKey</Code></Error>');
      return;
    }
    const partial = req.headers.range === 'bytes=0-3';
    const data = partial ? payload.subarray(0, 4) : payload;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('ETag', '"version-1"');
    if (!chunked || req.method === 'HEAD') res.setHeader('Content-Length', data.length);
    if (partial) res.setHeader('Content-Range', 'bytes 0-3/' + payload.length);
    res.writeHead(partial ? 206 : 200);
    res.end(data);
  });
  let app: ReturnType<typeof createApp>;
  let path: string;
  let auth: string;

  beforeAll(async () => {
    storage.listen(0, '127.0.0.1');
    await once(storage, 'listening');
    const address = storage.address();
    if (!address || typeof address === 'string') throw new Error('Expected local listener');
    vi.stubEnv('R2_ENDPOINT', 'http://127.0.0.1:' + address.port);
    vi.stubEnv('R2_ACCESS_KEY_ID', randomUUID());
    vi.stubEnv('R2_SECRET_ACCESS_KEY', randomUUID());
    vi.stubEnv('R2_BUCKET', 'local-test');
    app = createApp();
    await resetDb();
    const classId = await createClass();
    const account = { loginId: '1990010001', password: randomUUID() };
    const lecturerId = await createUser({ ...account, role: 'LECTURER' });
    await createTeachingAssignment(classId, lecturerId);
    const topic = await createTopic({ classId, createdBy: lecturerId, title: 'Indeks' });
    const material = await getPool().query<{ id: string }>(
      `INSERT INTO materials (topic_id, uploaded_by, vark_type, title, kind, object_key, mime, size_bytes)
       VALUES ($1, $2, 'VISUAL', 'Index', 'FILE', 'materials/index.pdf', 'application/pdf', $3)
       RETURNING id`,
      [topic, lecturerId, payload.length],
    );
    path = '/api/v1/materials/' + material.rows[0]!.id + '/content';
    auth = bearer((await loginAs(app, account.loginId, account.password)).accessToken);
  });
  beforeEach(() => {
    calls.length = 0;
    missing = false;
    chunked = false;
  });
  afterAll(async () => {
    storage.closeAllConnections();
    storage.close();
    vi.unstubAllEnvs();
    await closeDb();
  });

  it('streams a full file using a single GET and the metadata of that response', async () => {
    const response = await request(app).get(path).set('Authorization', auth).expect(200);
    expect(response.body).toEqual(payload);
    expect(response.headers['content-length']).toBe(String(payload.length));
    expect(response.headers.etag).toBe('"version-1"');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(calls).toEqual(['GET']);
  });

  it('does not fetch contents for a HEAD request or an invalid range', async () => {
    await request(app).head(path).set('Authorization', auth).expect(200);
    await request(app).get(path).set('Authorization', auth).set('Range', 'bytes=999-').expect(416);
    expect(calls).toEqual(['HEAD', 'HEAD']);
  });

  it('keeps range validation and restricts a partial read to the requested bytes', async () => {
    const response = await request(app).get(path).set('Authorization', auth)
      .set('Range', 'bytes=0-3').set('If-Range', '"version-1"').expect(206);
    expect(response.body).toEqual(payload.subarray(0, 4));
    expect(response.headers['content-range']).toBe('bytes 0-3/' + payload.length);
    expect(calls).toEqual(['HEAD', 'GET']);
  });

  it.each([
    { method: 'HEAD', range: 'bytes=0-3', phase: 'before headers' },
    { method: 'GET', range: undefined, phase: 'before headers' },
    { method: 'GET', range: undefined, phase: 'during streaming' },
  ])('releases $method on disconnect $phase', async ({ method, range, phase }) => {
    const listener = app.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Expected local listener');
    const started = new Promise<ServerResponse>((resolve) => { hold = resolve; });
    const client = get({
      host: '127.0.0.1',
      port: address.port,
      path,
      headers: { Authorization: auth, ...(range && { Range: range }) },
    });
    client.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNRESET') throw error;
    });
    try {
      const pending = await started;
      const closed = once(pending, 'close').then(() => true);
      if (phase === 'during streaming') {
        const response = once(client, 'response');
        pending.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': payload.length });
        pending.write(payload.subarray(0, 4));
        const [stream] = await response;
        const [chunk] = await once(stream, 'data');
        expect(chunk).toEqual(payload.subarray(0, 4));
      }
      client.destroy();
      expect(await Promise.race([closed, delay(1_500, false, { ref: false })])).toBe(true);
      expect(calls).toEqual([method]);
    } finally {
      hold = undefined;
      client.destroy();
      listener.closeAllConnections();
      listener.close();
      storage.closeAllConnections();
    }
  });

  it('preserves content length when GET omits it and reports absent files consistently', async () => {
    chunked = true;
    const response = await request(app).get(path).set('Authorization', auth).expect(200);
    expect(response.headers['content-length']).toBe(String(payload.length));
    expect(response.body).toEqual(payload);
    expect(calls).toEqual(['GET', 'HEAD', 'GET']);
    missing = true;
    const absent = await request(app).get(path).set('Authorization', auth).expect(404);
    expect(absent.body.error.code).toBe('MATERIAL_NOT_FOUND');
  });
});
