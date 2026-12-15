import { existsSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { getPool } from '../../src/db/client';
import { resetLoginThrottle } from '../../src/lib/login-throttle';
import { storageMode } from '../../src/lib/storage';
import { closeDb, createClass, createUser, resetDb } from '../helpers/db';
import { createTeachingAssignment, createTopic } from '../helpers/fixtures';
import { bearer, loginAs } from '../helpers/api';

// Konfigurasi R2 diwarisi dari shell/CI tidak boleh dipakai tes. Setup file
// global (tests/setup.ts) mengosongkan R2_* dan menetapkan direktori lokal
// sebelum modul aplikasi diimpor. Mock ini membuat kegagalan isolasi terlihat
// sebagai error keras, bukan unggahan diam-diam ke R2.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  class ForbiddenS3Client {
    constructor() {
      throw new Error('Klien R2 tidak boleh dibuat selama tes unggah lokal.');
    }
  }
  return { ...actual, S3Client: ForbiddenS3Client };
});

const app = createApp();
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

const LECTURER_LOGIN = '1990010001';
const LECTURER_PASSWORD = 'LecturerPass123';

const WAV_BYTES = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WAVE'),
]);
const M4A_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypM4A '),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
]);
const MP3_BYTES = Buffer.concat([Buffer.from('ID3'), Buffer.from([0x03, 0x00])]);
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00,
]);
const PDF_BYTES = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n');

let lecturerToken: string;
let topicId: string;

beforeEach(async () => {
  await resetDb();
  resetLoginThrottle();
  const classId = await createClass();
  const lecturerId = await createUser({
    loginId: LECTURER_LOGIN,
    password: LECTURER_PASSWORD,
    role: 'LECTURER',
  });
  await createTeachingAssignment(classId, lecturerId);
  topicId = await createTopic({
    classId,
    createdBy: lecturerId,
    title: 'Topik Alias MIME',
    status: 'PUBLISHED',
  });
  const session = await loginAs(app, LECTURER_LOGIN, LECTURER_PASSWORD);
  lecturerToken = session.accessToken;
});

afterAll(async () => {
  await closeDb();
});

function uploadFile(content: Buffer, filename: string, contentType: string) {
  return request(app)
    .post('/api/v1/lecturer/topics/' + topicId + '/materials/file')
    .set('Authorization', bearer(lecturerToken))
    .field('title', 'Materi ' + filename)
    .field('vark', 'AURAL')
    .attach('file', content, { filename, contentType });
}

describeDb('alias MIME upload materi', () => {
  it('menyimpan berkas di storage lokal tanpa membuat klien R2', async () => {
    expect(storageMode()).toBe('local');
    const storageRoot = process.env.LOCAL_STORAGE_DIR;
    expect(storageRoot).toBeTruthy();

    const response = await uploadFile(WAV_BYTES, 'materi-lokal.wav', 'audio/x-wav').expect(
      201,
    );
    const materialId = response.body.data.id as string;
    const stored = await getPool().query<{ object_key: string }>(
      'SELECT object_key FROM materials WHERE id = $1',
      [materialId],
    );
    const objectKey = stored.rows[0]!.object_key;
    expect(objectKey.startsWith('materials/')).toBe(true);
    expect(existsSync(path.join(storageRoot!, objectKey))).toBe(true);
  });

  it.each<[string, string, Buffer, string]>([
    ['audio/x-wav', 'materi.wav', WAV_BYTES, 'audio/wav'],
    ['audio/wave', 'materi-wave.wav', WAV_BYTES, 'audio/wav'],
    ['audio/vnd.wave', 'materi-vnd.wav', WAV_BYTES, 'audio/wav'],
    ['audio/x-m4a', 'materi.m4a', M4A_BYTES, 'audio/mp4'],
    ['audio/mp3', 'materi.mp3', MP3_BYTES, 'audio/mpeg'],
    ['image/jpg', 'materi.jpg', JPEG_BYTES, 'image/jpeg'],
    ['image/pjpeg', 'materi-p.jpg', JPEG_BYTES, 'image/jpeg'],
  ])(
    'menerima %s (%s) dan menyimpan MIME kanonis dari isi file',
    async (declared, filename, content, expectedMime) => {
      const response = await uploadFile(content, filename, declared).expect(201);
      const materialId = response.body.data.id as string;

      const stored = await getPool().query<{ mime: string | null }>(
        'SELECT mime FROM materials WHERE id = $1',
        [materialId],
      );
      expect(stored.rows[0]!.mime).toBe(expectedMime);
    },
  );

  it('menolak MIME yang tidak sesuai dengan isi file', async () => {
    const response = await uploadFile(PDF_BYTES, 'materi.pdf', 'audio/x-wav').expect(422);
    expect(response.body.error.code).toBe('INVALID_FILE_TYPE');
  });

  it('menolak tipe file yang tidak didukung', async () => {
    const response = await uploadFile(
      Buffer.from('plain text'),
      'materi.txt',
      'text/plain',
    ).expect(422);
    expect(response.body.error.code).toBe('INVALID_FILE_TYPE');
  });
});
