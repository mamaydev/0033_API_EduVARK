import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { getPool } from '../../src/db/client';
import { closeDb, createClass, createUser, resetDb } from '../helpers/db';
import { createTeachingAssignment, createTopic } from '../helpers/fixtures';

/**
 * Bukti langsung di PostgreSQL untuk tiga constraint SRS v1.0:
 * - A.2.5.9/AC-016: answer_text 1–10.000 karakter setelah `btrim`;
 * - A.2.5.9/AC-016: submitted_at tidak dapat diubah setelah insert;
 * - A.2.5.6/AC-005: materi LINK tidak membawa MIME.
 *
 * Migrasi 007 hanya mengubah constraint; tes ini memastikan database
 * sungguhan menolak/menerima baris sesuai aturan tersebut.
 */
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

let lecturerId: string;
let studentId: string;
let topicId: string;

beforeEach(async () => {
  await resetDb();
  const classId = await createClass();
  lecturerId = await createUser({
    loginId: '1990010001',
    password: 'LecturerPass123',
    role: 'LECTURER',
  });
  studentId = await createUser({
    loginId: '2025000001',
    password: 'StudentPass123',
    role: 'STUDENT',
  });
  await createTeachingAssignment(classId, lecturerId);
  topicId = await createTopic({
    classId,
    createdBy: lecturerId,
    title: 'Topik Constraint',
    status: 'PUBLISHED',
  });
});

afterAll(async () => {
  await closeDb();
});

async function createCaseStudy(): Promise<string> {
  // Satu topik hanya boleh punya satu studi kasus (`ux_case_topic`), jadi
  // setiap kasus memakai topik baru dalam kelas yang sama.
  const topic = await getPool().query<{ id: string }>(
    `INSERT INTO topics (class_id, created_by, title, sort_order, status)
     SELECT src.class_id, src.created_by,
            'Topik Uji ' || left(gen_random_uuid()::text, 8),
            (SELECT coalesce(max(t2.sort_order), 0) + 1
             FROM topics t2
             WHERE t2.class_id = src.class_id),
            'PUBLISHED'
     FROM topics src
     WHERE src.id = $1
     RETURNING id`,
    [topicId],
  );
  const result = await getPool().query<{ id: string }>(
    `INSERT INTO case_studies (topic_id, created_by, instructions, deadline_at)
     VALUES ($1, $2, 'Kerjakan studi kasus', now() + interval '1 day')
     RETURNING id`,
    [topic.rows[0]!.id, lecturerId],
  );
  return result.rows[0]!.id;
}

function insertSubmission(caseId: string, answerText: string) {
  return getPool().query<{ id: string }>(
    `INSERT INTO submissions (case_study_id, student_id, answer_text)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [caseId, studentId, answerText],
  );
}

function insertLinkMaterial(mime: string | null) {
  return getPool().query<{ id: string }>(
    `INSERT INTO materials (topic_id, uploaded_by, vark_type, title, kind, url, mime)
     VALUES ($1, $2, 'VISUAL', 'Materi tautan', 'LINK', 'https://example.com/materi', $3)
     RETURNING id`,
    [topicId, lecturerId, mime],
  );
}

describeDb('constraint SRS v1.0 pada database', () => {
  describe('ck_submission_length dengan btrim', () => {
    it('menolak jawaban yang kosong setelah spasi dipangkas', async () => {
      const caseId = await createCaseStudy();

      await expect(insertSubmission(caseId, '   ')).rejects.toMatchObject({
        code: '23514',
        constraint: 'ck_submission_length',
      });
    });

    it('menerima tepat 10.000 karakter dan menolak 10.001 karakter', async () => {
      const acceptedCase = await createCaseStudy();
      await expect(
        insertSubmission(acceptedCase, 'a'.repeat(10000)),
      ).resolves.toBeDefined();

      const rejectedCase = await createCaseStudy();
      await expect(
        insertSubmission(rejectedCase, 'a'.repeat(10001)),
      ).rejects.toMatchObject({
        code: '23514',
        constraint: 'ck_submission_length',
      });
    });

    it('menyimpan spasi di sekitar jawaban yang sah tanpa mengubah isinya', async () => {
      const caseId = await createCaseStudy();
      const inserted = await insertSubmission(caseId, '  jawaban  ');

      const stored = await getPool().query<{ answer_text: string }>(
        'SELECT answer_text FROM submissions WHERE id = $1',
        [inserted.rows[0]!.id],
      );
      expect(stored.rows[0]!.answer_text).toBe('  jawaban  ');
    });
  });

  describe('enforce_submission_immutable', () => {
    it('menolak perubahan submitted_at dan answer_text tanpa mengubah baris', async () => {
      const caseId = await createCaseStudy();
      const inserted = await insertSubmission(caseId, 'Jawaban sah');
      const submissionId = inserted.rows[0]!.id;
      const before = await getPool().query<{ submitted_at: Date; answer_text: string }>(
        'SELECT submitted_at, answer_text FROM submissions WHERE id = $1',
        [submissionId],
      );

      await expect(
        getPool().query(
          `UPDATE submissions
           SET submitted_at = submitted_at + interval '1 hour'
           WHERE id = $1`,
          [submissionId],
        ),
      ).rejects.toMatchObject({ code: 'P0001', message: 'SUBMISSION_IMMUTABLE' });

      await expect(
        getPool().query(
          'UPDATE submissions SET answer_text = $1 WHERE id = $2',
          ['Jawaban diubah', submissionId],
        ),
      ).rejects.toMatchObject({ code: 'P0001', message: 'SUBMISSION_IMMUTABLE' });

      const after = await getPool().query<{ submitted_at: Date; answer_text: string }>(
        'SELECT submitted_at, answer_text FROM submissions WHERE id = $1',
        [submissionId],
      );
      expect(after.rows[0]!.submitted_at.toISOString()).toBe(
        before.rows[0]!.submitted_at.toISOString(),
      );
      expect(after.rows[0]!.answer_text).toBe(before.rows[0]!.answer_text);
    });
  });

  describe('ck_material_shape untuk LINK', () => {
    it('menolak materi LINK yang membawa MIME', async () => {
      await expect(insertLinkMaterial('application/pdf')).rejects.toMatchObject({
        code: '23514',
        constraint: 'ck_material_shape',
      });
    });

    it('menerima materi LINK tanpa MIME', async () => {
      await expect(insertLinkMaterial(null)).resolves.toBeDefined();
    });
  });
});
