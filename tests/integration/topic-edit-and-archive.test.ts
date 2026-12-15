import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { getPool } from '../../src/db/client';
import { resetLoginThrottle } from '../../src/lib/login-throttle';
import { closeDb, createClass, createUser, resetDb } from '../helpers/db';
import {
  createCaseWithSubmission,
  createEnrollment,
  createTeachingAssignment,
  createTopic,
} from '../helpers/fixtures';
import { bearer, loginAs } from '../helpers/api';

/**
 * Remediasi cross-check P5 (FR-009 / DEC-002):
 * - PATCH topik harus membedakan `description` DIHILANGKAN (tidak berubah) dari
 *   `description: null` (dikosongkan) dan menyimpannya secara persisten.
 * - FR-009/AC-004: arsip topik selalu diizinkan meski sudah ada submission dan
 *   nilai. Baris akademik tetap utuh dan hapus fisik tetap ditolak trigger.
 */
const app = createApp();
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

const LECTURER_LOGIN_ID = '1990010002';
const LECTURER_PASSWORD = 'LecturerPass123';
const STUDENT_LOGIN_ID = '2025000002';
const STUDENT_PASSWORD = 'StudentPass123';

let lecturerToken: string;
let studentId: string;
let classId: string;
let lecturerId: string;

function patchTopic(topicId: string, body: Record<string, unknown>) {
  return request(app)
    .patch('/api/v1/lecturer/topics/' + topicId)
    .set('Authorization', bearer(lecturerToken))
    .send(body);
}

function getLecturerTopic(topicId: string) {
  return request(app)
    .get('/api/v1/lecturer/topics/' + topicId)
    .set('Authorization', bearer(lecturerToken));
}

async function createPublishedTopic(title: string, sortOrder = 1): Promise<string> {
  return createTopic({
    classId,
    createdBy: lecturerId,
    title,
    status: 'PUBLISHED',
    sortOrder,
  });
}

describeDb('topic edit description and archive protection', () => {
  beforeEach(async () => {
    await resetDb();
    resetLoginThrottle();
    classId = await createClass();
    lecturerId = await createUser({
      loginId: LECTURER_LOGIN_ID,
      password: LECTURER_PASSWORD,
      role: 'LECTURER',
    });
    await createTeachingAssignment(classId, lecturerId);
    studentId = await createUser({
      loginId: STUDENT_LOGIN_ID,
      password: STUDENT_PASSWORD,
      role: 'STUDENT',
    });
    await createEnrollment(classId, studentId);

    const lecturer = await loginAs(app, LECTURER_LOGIN_ID, LECTURER_PASSWORD);
    lecturerToken = lecturer.accessToken;
  });

  afterAll(async () => {
    await closeDb();
  });

  it('clears description when the body contains description: null and persists it', async () => {
    const topicId = await createPublishedTopic('Topik Deskripsi');
    await patchTopic(topicId, { description: 'Deskripsi awal' }).expect(200);

    const cleared = await patchTopic(topicId, {
      title: 'Topik Deskripsi',
      description: null,
    }).expect(200);

    expect(cleared.body.data.description).toBeNull();
    expect(cleared.body.data.title).toBe('Topik Deskripsi');
    // Publikasi tidak berubah karena edit konten.
    expect(cleared.body.data.status).toBe('PUBLISHED');

    // Buka ulang (GET) memakai ID yang sama: deskripsi tetap kosong.
    const reloaded = await getLecturerTopic(topicId).expect(200);
    expect(reloaded.body.data.id).toBe(topicId);
    expect(reloaded.body.data.description).toBeNull();
  });

  it('keeps existing description when the field is omitted from the body', async () => {
    const topicId = await createPublishedTopic('Topik Tanpa Ubah Deskripsi');
    await patchTopic(topicId, { description: 'Deskripsi tetap' }).expect(200);

    const renamed = await patchTopic(topicId, { title: 'Judul Baru Saja' }).expect(200);

    expect(renamed.body.data.title).toBe('Judul Baru Saja');
    expect(renamed.body.data.description).toBe('Deskripsi tetap');

    const reloaded = await getLecturerTopic(topicId).expect(200);
    expect(reloaded.body.data.description).toBe('Deskripsi tetap');
  });

  it('replaces description text and persists it on reload', async () => {
    const topicId = await createPublishedTopic('Topik Ganti Deskripsi');
    await patchTopic(topicId, { description: 'Lama' }).expect(200);

    await patchTopic(topicId, { description: 'Deskripsi definitif' }).expect(200);

    const reloaded = await getLecturerTopic(topicId).expect(200);
    expect(reloaded.body.data.description).toBe('Deskripsi definitif');
  });

  it('rejects PATCH without any updatable field', async () => {
    const topicId = await createPublishedTopic('Topik Validasi');

    const response = await patchTopic(topicId, {}).expect(422);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('archives a topic that already has a submission and assessment without deleting academic rows', async () => {
    const topicId = await createPublishedTopic('Topik dengan Submission');
    const caseId = await createCaseWithSubmission({ topicId, lecturerId, studentId });
    const submission = await getPool().query<{ id: string }>(
      'SELECT id FROM submissions WHERE case_study_id = $1',
      [caseId],
    );
    const submissionId = submission.rows[0]!.id;
    await getPool().query(
      `INSERT INTO assessments (submission_id, assessed_by, score, comment)
       VALUES ($1, $2, $3, $4)`,
      [submissionId, lecturerId, 88, 'Sudah sesuai'],
    );

    await request(app)
      .delete('/api/v1/lecturer/topics/' + topicId)
      .set('Authorization', bearer(lecturerToken))
      .expect(204);

    // Topik terarsip: tidak lagi terbaca dosen maupun mahasiswa.
    await getLecturerTopic(topicId).expect(404);

    const studentSession = await loginAs(app, STUDENT_LOGIN_ID, STUDENT_PASSWORD);
    await request(app)
      .post('/api/v1/auth/vark')
      .set('Authorization', bearer(studentSession.accessToken))
      .send({ vark: 'VISUAL' })
      .expect(200);
    const studentTopics = await request(app)
      .get('/api/v1/topics')
      .set('Authorization', bearer(studentSession.accessToken))
      .expect(200);
    expect(
      studentTopics.body.data.some((topic: { id: string }) => topic.id === topicId),
    ).toBe(false);

    // Submission dan nilai tetap utuh.
    const academic = await getPool().query<{
      answer_text: string;
      score: number;
      comment: string | null;
    }>(
      `SELECT s.answer_text, a.score, a.comment
       FROM submissions s
       JOIN assessments a ON a.submission_id = s.id
       WHERE s.case_study_id = $1`,
      [caseId],
    );
    expect(academic.rows).toHaveLength(1);
    expect(academic.rows[0]!.answer_text).toBe('Jawaban uji');
    expect(academic.rows[0]!.score).toBe(88);
    expect(academic.rows[0]!.comment).toBe('Sudah sesuai');

    // Arsip adalah soft delete dan tercatat di audit.
    const archived = await getPool().query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM topics WHERE id = $1',
      [topicId],
    );
    expect(archived.rows[0]!.deleted_at).not.toBeNull();

    const audit = await getPool().query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM audit_logs
       WHERE action = 'TOPIC_ARCHIVED' AND entity = 'TOPIC' AND entity_id = $1`,
      [topicId],
    );
    expect(Number(audit.rows[0]!.count)).toBe(1);

    // Pengaman hapus fisik tetap berlaku.
    await expect(
      getPool().query('DELETE FROM topics WHERE id = $1', [topicId]),
    ).rejects.toMatchObject({ code: 'P0001' });

    const stillThere = await getPool().query<{ count: string }>(
      'SELECT count(*)::text AS count FROM topics WHERE id = $1',
      [topicId],
    );
    expect(Number(stillThere.rows[0]!.count)).toBe(1);
  });

  it('archives a topic without academic data', async () => {
    const topicId = await createPublishedTopic('Topik Tanpa Submission');

    await request(app)
      .delete('/api/v1/lecturer/topics/' + topicId)
      .set('Authorization', bearer(lecturerToken))
      .expect(204);

    await getLecturerTopic(topicId).expect(404);
  });

  it('records TOPIC_ARCHIVED exactly once when two DELETEs race', async () => {
    const topicId = await createPublishedTopic('Topik Arsip Bersamaan');

    function deleteTopic() {
      return request(app)
        .delete('/api/v1/lecturer/topics/' + topicId)
        .set('Authorization', bearer(lecturerToken));
    }

    const [first, second] = await Promise.all([deleteTopic(), deleteTopic()]);
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).toEqual([204, 404]);
    const rejected = first.status === 404 ? first : second;
    expect(rejected.body.error.code).toBe('TOPIC_NOT_FOUND');

    async function archiveAuditCount(): Promise<number> {
      const result = await getPool().query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM audit_logs
         WHERE action = 'TOPIC_ARCHIVED' AND entity = 'TOPIC' AND entity_id = $1`,
        [topicId],
      );
      return Number(result.rows[0]!.count);
    }

    expect(await archiveAuditCount()).toBe(1);

    // Pengulangan setelah arsip tidak menambah audit.
    await deleteTopic().expect(404);
    expect(await archiveAuditCount()).toBe(1);

    const topic = await getPool().query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM topics WHERE id = $1',
      [topicId],
    );
    expect(topic.rows[0]!.deleted_at).not.toBeNull();
  });
});
