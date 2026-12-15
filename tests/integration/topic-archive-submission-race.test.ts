import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { getPool } from '../../src/db/client';
import { resetLoginThrottle } from '../../src/lib/login-throttle';
import { closeDb, createClass, createUser } from '../helpers/db';
import {
  createEnrollment,
  createTeachingAssignment,
  createTopic,
} from '../helpers/fixtures';
import { bearer, loginAs } from '../helpers/api';
import { RaceLifecycle } from '../helpers/race-lifecycle';

/**
 * FR-009/FR-025: pengiriman dan arsip harus bersaing pada baris topik yang
 * sama. Tes ini tidak memakai `Promise.all` atau sleep sebagai bukti overlap;
 * ia memakai koneksi PostgreSQL terpisah, lock yang ditahan, dan
 * `pg_blocking_pids()` untuk membuktikan backend tertentu benar-benar menunggu
 * pada lock yang dimaksud.
 *
 * Seluruh koneksi, fixture DDL, dan cleanup memakai `RaceLifecycle` yang
 * memvalidasi target disposable sebelum koneksi pertama. Request HTTP dicatat
 * sejak dimulai sehingga teardown dapat menunggu pekerjaan server selesai
 * sebelum menghapus trigger/function.
 */
const app = createApp();
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

const LECTURER_LOGIN = '1990010031';
const STUDENT_LOGIN = '2025000031';
const PASSWORD = 'RacePass123';
const ADVISORY_KEY = 8_231_456_789_012;
const SUBMISSION_TRIGGER = 'test_block_submission_insert';
const SUBMISSION_FUNCTION = 'test_block_submission_insert';
const TOPIC_TRIGGER = 'test_block_topic_archive';
const TOPIC_FUNCTION = 'test_block_topic_archive';

const lifecycle = new RaceLifecycle();

let classId: string;
let lecturerId: string;
let studentId: string;
let topicId: string;
let caseId: string;
let lecturerToken: string;
let studentToken: string;

function withDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(label + ' melewati batas waktu 5 detik')),
      5_000,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function createCase(topic: string, lecturer: string): Promise<string> {
  const result = await getPool().query<{ id: string }>(
    `
      INSERT INTO case_studies (topic_id, created_by, instructions, deadline_at)
      VALUES ($1, $2, 'Kerjakan studi kasus', now() + interval '1 day')
      RETURNING id
    `,
    [topic, lecturer],
  );
  return result.rows[0]!.id;
}

function submit() {
  return lifecycle.trackRequest(
    request(app)
      .post('/api/v1/topics/' + topicId + '/case/submission')
      .set('Authorization', bearer(studentToken))
      .send({ answerText: 'Jawaban balapan arsip' }),
    'pengiriman jawaban',
  );
}

function archive() {
  return lifecycle.trackRequest(
    request(app)
      .delete('/api/v1/lecturer/topics/' + topicId)
      .set('Authorization', bearer(lecturerToken)),
    'arsip topik',
  );
}

describeDb('balapan pengiriman dan arsip topik', () => {
  beforeEach(async () => {
    // Guard target berjalan sebelum koneksi pertama. Jika ditolak, afterEach
    // memanggil teardown yang tidak membuka koneksi atau mengirim SQL.
    await lifecycle.start();
    lifecycle.assertPoolTarget(getPool());
    await lifecycle.resetDatabase();
    resetLoginThrottle();

    classId = await createClass();
    lecturerId = await createUser({
      loginId: LECTURER_LOGIN,
      password: PASSWORD,
      role: 'LECTURER',
    });
    await createTeachingAssignment(classId, lecturerId);

    studentId = await createUser({
      loginId: STUDENT_LOGIN,
      password: PASSWORD,
      role: 'STUDENT',
      fullName: 'Mahasiswa Balapan',
    });
    await createEnrollment(classId, studentId);
    await getPool().query(
      `UPDATE users SET vark_type = 'KINESTHETIC' WHERE id = $1`,
      [studentId],
    );

    topicId = await createTopic({
      classId,
      createdBy: lecturerId,
      title: 'Topik Balapan Arsip',
      status: 'PUBLISHED',
    });
    caseId = await createCase(topicId, lecturerId);

    lecturerToken = (
      await lifecycle.trackRequest(
        loginAs(app, LECTURER_LOGIN, PASSWORD),
        'login dosen',
      )
    ).accessToken;
    studentToken = (
      await lifecycle.trackRequest(
        loginAs(app, STUDENT_LOGIN, PASSWORD),
        'login mahasiswa',
      )
    ).accessToken;
  });

  afterEach(async () => {
    await lifecycle.teardown();
  }, 20_000);

  afterAll(async () => {
    await closeDb();
  });

  it(
    'arsip yang commit lebih dulu membuat pengiriman menunggu lalu 404 tanpa submission/audit',
    async () => {
      await lifecycle.createBlockingTrigger({
        functionName: TOPIC_FUNCTION,
        triggerName: TOPIC_TRIGGER,
        table: 'topics',
        timing: 'AFTER',
        event: 'UPDATE OF deleted_at',
        when: 'OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL',
        advisoryKey: ADVISORY_KEY,
      });
      const controlPid = await lifecycle.holdAdvisoryLock(ADVISORY_KEY);

      let archiveSettled = false;
      const archivePromise = archive();
      archivePromise.then(
        () => {
          archiveSettled = true;
        },
        () => {
          archiveSettled = true;
        },
      );

      // Arsip sudah mengubah/mengunci baris topik, lalu berhenti di AFTER
      // UPDATE trigger yang menunggu advisory lock koneksi kontrol.
      const archivePid = await lifecycle.waitForBlockedBy(
        controlPid,
        '%UPDATE topics%',
      );
      expect(archiveSettled).toBe(false);

      let submissionSettled = false;
      const submissionPromise = submit();
      submissionPromise.then(
        () => {
          submissionSettled = true;
        },
        () => {
          submissionSettled = true;
        },
      );

      // Pengiriman menunggu lock topik yang dipegang transaksi arsip.
      await lifecycle.waitForBlockedBy(archivePid, '%case_studies%');
      expect(submissionSettled).toBe(false);

      await lifecycle.releaseControlLock();

      const archiveResponse = await withDeadline(archivePromise, 'arsip');
      expect(archiveResponse.status).toBe(204);

      const response = await withDeadline(submissionPromise, 'pengiriman');
      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe('CASE_NOT_FOUND');

      const submissions = await getPool().query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM submissions
         WHERE case_study_id = $1 AND student_id = $2`,
        [caseId, studentId],
      );
      expect(Number(submissions.rows[0]!.count)).toBe(0);

      const submissionAudit = await getPool().query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM audit_logs
         WHERE action = 'SUBMISSION_CREATED' AND actor_id = $1`,
        [studentId],
      );
      expect(Number(submissionAudit.rows[0]!.count)).toBe(0);

      const archiveAudit = await getPool().query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM audit_logs
         WHERE action = 'TOPIC_ARCHIVED' AND entity = 'TOPIC' AND entity_id = $1`,
        [topicId],
      );
      expect(Number(archiveAudit.rows[0]!.count)).toBe(1);

      const archived = await getPool().query<{ deleted_at: Date | null }>(
        'SELECT deleted_at FROM topics WHERE id = $1',
        [topicId],
      );
      expect(archived.rows[0]!.deleted_at).not.toBeNull();
    },
    20_000,
  );

  it(
    'pengiriman yang commit lebih dulu menahan arsip sampai jawaban tersimpan',
    async () => {
      await lifecycle.createBlockingTrigger({
        functionName: SUBMISSION_FUNCTION,
        triggerName: SUBMISSION_TRIGGER,
        table: 'submissions',
        timing: 'BEFORE',
        event: 'INSERT',
        advisoryKey: ADVISORY_KEY,
      });
      const controlPid = await lifecycle.holdAdvisoryLock(ADVISORY_KEY);

      let submissionSettled = false;
      const submissionPromise = submit();
      submissionPromise.then(
        () => {
          submissionSettled = true;
        },
        () => {
          submissionSettled = true;
        },
      );

      // Pengiriman sudah memegang lock topik, lalu berhenti di trigger BEFORE
      // INSERT yang menunggu advisory lock milik koneksi kontrol.
      const submissionPid = await lifecycle.waitForBlockedBy(
        controlPid,
        '%INSERT INTO submissions%',
      );
      expect(submissionSettled).toBe(false);

      let archiveSettled = false;
      const archivePromise = archive();
      archivePromise.then(
        () => {
          archiveSettled = true;
        },
        () => {
          archiveSettled = true;
        },
      );

      // Arsip harus menunggu lock topik yang dipegang pengiriman.
      await lifecycle.waitForBlockedBy(submissionPid, '%UPDATE topics%');
      expect(archiveSettled).toBe(false);
      expect(submissionSettled).toBe(false);

      await lifecycle.releaseControlLock();

      const submissionResponse = await withDeadline(
        submissionPromise,
        'pengiriman',
      );
      expect(submissionResponse.status).toBe(201);
      const submissionId = submissionResponse.body.data.submissionId as string;

      const archiveResponse = await withDeadline(archivePromise, 'arsip');
      expect(archiveResponse.status).toBe(204);

      const stored = await getPool().query<{ answer_text: string }>(
        'SELECT answer_text FROM submissions WHERE id = $1',
        [submissionId],
      );
      expect(stored.rows[0]!.answer_text).toBe('Jawaban balapan arsip');

      const submissionCount = await getPool().query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM submissions
         WHERE case_study_id = $1 AND student_id = $2`,
        [caseId, studentId],
      );
      expect(Number(submissionCount.rows[0]!.count)).toBe(1);

      const createdAudit = await getPool().query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM audit_logs
         WHERE action = 'SUBMISSION_CREATED' AND actor_id = $1`,
        [studentId],
      );
      expect(Number(createdAudit.rows[0]!.count)).toBe(1);

      const archivedAudit = await getPool().query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM audit_logs
         WHERE action = 'TOPIC_ARCHIVED' AND entity = 'TOPIC' AND entity_id = $1`,
        [topicId],
      );
      expect(Number(archivedAudit.rows[0]!.count)).toBe(1);

      const topic = await getPool().query<{ deleted_at: Date | null }>(
        'SELECT deleted_at FROM topics WHERE id = $1',
        [topicId],
      );
      expect(topic.rows[0]!.deleted_at).not.toBeNull();

      // r2: riwayat tetap dapat dibaca dan dinilai dosen kelas setelah arsip.
      const detail = await lifecycle.trackRequest(
        request(app)
          .get('/api/v1/submissions/' + submissionId)
          .set('Authorization', bearer(lecturerToken)),
        'baca submission',
      );
      expect(detail.status).toBe(200);
      expect(detail.body.data).toMatchObject({
        id: submissionId,
        answerText: 'Jawaban balapan arsip',
        status: 'MENUNGGU_PENILAIAN',
      });

      const assessment = await lifecycle.trackRequest(
        request(app)
          .post('/api/v1/submissions/' + submissionId + '/assessment')
          .set('Authorization', bearer(lecturerToken))
          .send({ score: 85, comment: 'Dinilai setelah arsip' }),
        'nilai submission',
      );
      expect(assessment.status).toBe(201);

      const storedAssessment = await getPool().query<{
        score: number;
        comment: string | null;
      }>('SELECT score, comment FROM assessments WHERE submission_id = $1', [
        submissionId,
      ]);
      expect(storedAssessment.rows[0]).toMatchObject({
        score: 85,
        comment: 'Dinilai setelah arsip',
      });
    },
    20_000,
  );
});
