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
 * FR-009/FR-026–FR-028/FR-057/AC-004/AC-009/AC-010:
 * arsip topik menyembunyikan topik dari daftar/pengiriman aktif, tetapi tidak
 * menghapus atau mengunci riwayat akademik. Dosen kelas tetap dapat membaca
 * daftar, detail, dan memberi nilai pertama; mahasiswa pemilik dengan
 * enrollment ACTIVE tetap dapat membaca nilai/komentar. Akses pihak lain dan
 * perubahan nilai final tetap ditolak.
 */
const app = createApp();
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

const LECTURER_LOGIN = '1990010011';
const OTHER_LECTURER_LOGIN = '1990010012';
const OWNER_LOGIN = '2025000011';
const OTHER_STUDENT_LOGIN = '2025000012';
const PENDING_STUDENT_LOGIN = '2025000013';
const PASSWORD = 'StudentPass123';

let classId: string;
let lecturerId: string;
let topicId: string;
let caseId: string;
let submissionId: string;
let ownerStudentId: string;
let pendingStudentId: string;
let lecturerToken: string;
let otherLecturerToken: string;
let ownerToken: string;
let otherStudentToken: string;
let pendingStudentToken: string;

async function makeKinesthetic(studentId: string): Promise<void> {
  await getPool().query(`UPDATE users SET vark_type = 'KINESTHETIC' WHERE id = $1`, [
    studentId,
  ]);
}

function archiveTopic() {
  return request(app)
    .delete('/api/v1/lecturer/topics/' + topicId)
    .set('Authorization', bearer(lecturerToken));
}

function getSubmission(token: string, id = submissionId) {
  return request(app)
    .get('/api/v1/submissions/' + id)
    .set('Authorization', bearer(token));
}

function listSubmissions(token: string) {
  return request(app)
    .get('/api/v1/lecturer/cases/' + caseId + '/submissions')
    .set('Authorization', bearer(token));
}

function listLecturerArchive(token: string) {
  return request(app)
    .get('/api/v1/lecturer/archive/topics')
    .set('Authorization', bearer(token));
}

function listStudentArchive(token: string) {
  return request(app)
    .get('/api/v1/student/archive/submissions')
    .set('Authorization', bearer(token));
}

function grade(token: string, body: Record<string, unknown>) {
  return request(app)
    .post('/api/v1/submissions/' + submissionId + '/assessment')
    .set('Authorization', bearer(token))
    .send(body);
}

describeDb('riwayat akademik setelah topik diarsipkan', () => {
  beforeEach(async () => {
    await resetDb();
    resetLoginThrottle();

    classId = await createClass();
    lecturerId = await createUser({
      loginId: LECTURER_LOGIN,
      password: PASSWORD,
      role: 'LECTURER',
    });
    await createTeachingAssignment(classId, lecturerId);
    await createUser({
      loginId: OTHER_LECTURER_LOGIN,
      password: PASSWORD,
      role: 'LECTURER',
    });

    ownerStudentId = await createUser({
      loginId: OWNER_LOGIN,
      password: PASSWORD,
      role: 'STUDENT',
      fullName: 'Mahasiswa Pemilik',
    });
    const otherStudentId = await createUser({
      loginId: OTHER_STUDENT_LOGIN,
      password: PASSWORD,
      role: 'STUDENT',
      fullName: 'Mahasiswa Lain',
    });
    pendingStudentId = await createUser({
      loginId: PENDING_STUDENT_LOGIN,
      password: PASSWORD,
      role: 'STUDENT',
      fullName: 'Mahasiswa Belum Mengirim',
    });
    await createEnrollment(classId, ownerStudentId);
    await createEnrollment(classId, otherStudentId);
    await createEnrollment(classId, pendingStudentId);
    await makeKinesthetic(ownerStudentId);
    await makeKinesthetic(pendingStudentId);

    topicId = await createTopic({
      classId,
      createdBy: lecturerId,
      title: 'Topik Riwayat Akademik',
      status: 'PUBLISHED',
    });
    caseId = await createCaseWithSubmission({ topicId, lecturerId, studentId: ownerStudentId });
    const submission = await getPool().query<{ id: string }>(
      'SELECT id FROM submissions WHERE case_study_id = $1 AND student_id = $2',
      [caseId, ownerStudentId],
    );
    submissionId = submission.rows[0]!.id;

    lecturerToken = (await loginAs(app, LECTURER_LOGIN, PASSWORD)).accessToken;
    otherLecturerToken = (await loginAs(app, OTHER_LECTURER_LOGIN, PASSWORD)).accessToken;
    ownerToken = (await loginAs(app, OWNER_LOGIN, PASSWORD)).accessToken;
    otherStudentToken = (await loginAs(app, OTHER_STUDENT_LOGIN, PASSWORD)).accessToken;
    pendingStudentToken = (await loginAs(app, PENDING_STUDENT_LOGIN, PASSWORD)).accessToken;
  });

  afterAll(async () => {
    await closeDb();
  });

  it('menampilkan topik sebelum arsip, menyembunyikannya sesudah arsip, dan mempertahankan daftar pengumpulan', async () => {
    const before = await request(app)
      .get('/api/v1/topics')
      .set('Authorization', bearer(ownerToken))
      .expect(200);
    expect(before.body.data.some((topic: { id: string }) => topic.id === topicId)).toBe(true);

    await archiveTopic().expect(204);

    const after = await request(app)
      .get('/api/v1/topics')
      .set('Authorization', bearer(ownerToken))
      .expect(200);
    expect(after.body.data.some((topic: { id: string }) => topic.id === topicId)).toBe(false);

    const list = await listSubmissions(lecturerToken).expect(200);
    const ownerRow = list.body.data.find(
      (row: { studentId: string }) => row.studentId === ownerStudentId,
    );
    expect(ownerRow).toMatchObject({
      submissionId,
      status: 'MENUNGGU_PENILAIAN',
      score: null,
    });
    const pendingRow = list.body.data.find(
      (row: { studentId: string }) => row.studentId === pendingStudentId,
    );
    expect(pendingRow).toMatchObject({ submissionId: null, status: 'BELUM_MENGUMPULKAN' });

    const detail = await getSubmission(lecturerToken).expect(200);
    expect(detail.body.data).toMatchObject({
      id: submissionId,
      studentId: ownerStudentId,
      answerText: 'Jawaban uji',
      status: 'MENUNGGU_PENILAIAN',
    });
  });

  it('mengizinkan dosen kelas memberi nilai pertama setelah arsip dan mahasiswa pemilik membaca nilai itu', async () => {
    await archiveTopic().expect(204);

    await grade(lecturerToken, { score: 90, comment: 'Analisis tepat' }).expect(201);

    const stored = await getPool().query<{
      score: number;
      comment: string | null;
      assessed_by: string;
    }>(
      `SELECT a.score, a.comment, a.assessed_by
       FROM assessments a
       JOIN submissions s ON s.id = a.submission_id
       WHERE s.id = $1`,
      [submissionId],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]).toMatchObject({
      score: 90,
      comment: 'Analisis tepat',
      assessed_by: lecturerId,
    });

    const ownerView = await getSubmission(ownerToken).expect(200);
    expect(ownerView.body.data).toMatchObject({
      id: submissionId,
      answerText: 'Jawaban uji',
      status: 'SUDAH_DINILAI',
      score: 90,
      comment: 'Analisis tepat',
    });

    // Nilai dan komentar final tidak dapat diubah.
    const second = await grade(lecturerToken, { score: 10, comment: 'Ubah' }).expect(409);
    expect(second.body.error.code).toBe('ALREADY_ASSESSED');
    const unchanged = await getPool().query<{ score: number; comment: string | null }>(
      'SELECT score, comment FROM assessments WHERE submission_id = $1',
      [submissionId],
    );
    expect(unchanged.rows[0]).toMatchObject({ score: 90, comment: 'Analisis tepat' });

    // Dosen kelas tetap dapat membaca riwayat setelah nilai tersimpan.
    const lecturerView = await getSubmission(lecturerToken).expect(200);
    expect(lecturerView.body.data).toMatchObject({ score: 90, comment: 'Analisis tepat' });
  });

  it('menolak dosen kelas lain, mahasiswa lain, dan pemilik dengan enrollment LEFT', async () => {
    await archiveTopic().expect(204);

    const otherLecturerList = await listSubmissions(otherLecturerToken).expect(403);
    expect(otherLecturerList.body.error.code).toBe('CLASS_FORBIDDEN');

    const otherLecturerDetail = await getSubmission(otherLecturerToken).expect(403);
    expect(otherLecturerDetail.body.error.code).toBe('CLASS_FORBIDDEN');

    const otherStudentDetail = await getSubmission(otherStudentToken).expect(403);
    expect(otherStudentDetail.body.error.code).toBe('SUBMISSION_FORBIDDEN');

    await getPool().query(
      `UPDATE enrollments SET status = 'LEFT', left_at = now()
       WHERE class_id = $1 AND student_id = $2`,
      [classId, ownerStudentId],
    );

    const leftOwner = await getSubmission(ownerToken).expect(403);
    expect(leftOwner.body.error.code).toBe('ENROLLMENT_INACTIVE');

    // Dosen berwenang tetap dapat membaca data yang sama.
    await getSubmission(lecturerToken).expect(200);
  });

  it('menyediakan daftar riwayat dosen hanya untuk topik terarsip di kelasnya', async () => {
    const before = await listLecturerArchive(lecturerToken).expect(200);
    expect(before.body.data).toEqual([]);

    await archiveTopic().expect(204);

    const archive = await listLecturerArchive(lecturerToken).expect(200);
    expect(archive.body.data).toHaveLength(1);
    expect(archive.body.data[0]).toMatchObject({
      topicId,
      title: 'Topik Riwayat Akademik',
      caseId,
      submissionCount: 1,
    });
    expect(typeof archive.body.data[0].archivedAt).toBe('string');

    const otherLecturer = await listLecturerArchive(otherLecturerToken).expect(200);
    expect(otherLecturer.body.data).toEqual([]);
  });

  it('menyediakan daftar riwayat nilai mahasiswa pemilik dengan enrollment ACTIVE', async () => {
    const before = await listStudentArchive(ownerToken).expect(200);
    expect(before.body.data).toEqual([]);

    await archiveTopic().expect(204);
    await grade(lecturerToken, { score: 88, comment: 'Riwayat terbaca' }).expect(201);

    const archive = await listStudentArchive(ownerToken).expect(200);
    expect(archive.body.data).toHaveLength(1);
    expect(archive.body.data[0]).toMatchObject({
      submissionId,
      caseStudyId: caseId,
      topicId,
      topicTitle: 'Topik Riwayat Akademik',
      status: 'SUDAH_DINILAI',
      score: 88,
      comment: 'Riwayat terbaca',
    });

    const otherStudent = await listStudentArchive(otherStudentToken).expect(200);
    expect(otherStudent.body.data).toEqual([]);

    const pendingStudent = await listStudentArchive(pendingStudentToken).expect(200);
    expect(pendingStudent.body.data).toEqual([]);

    await getPool().query(
      `UPDATE enrollments SET status = 'LEFT', left_at = now()
       WHERE class_id = $1 AND student_id = $2`,
      [classId, ownerStudentId],
    );

    const leftOwner = await listStudentArchive(ownerToken).expect(200);
    expect(leftOwner.body.data).toEqual([]);
  });

  it('tidak menampilkan riwayat topik yang masih aktif', async () => {
    await grade(lecturerToken, { score: 75, comment: null }).expect(201);

    const studentArchive = await listStudentArchive(ownerToken).expect(200);
    expect(studentArchive.body.data).toEqual([]);

    const lecturerArchive = await listLecturerArchive(lecturerToken).expect(200);
    expect(lecturerArchive.body.data).toEqual([]);
  });

  it('menolak pengiriman baru setelah arsip meski mahasiswa Kinesthetic memenuhi syarat', async () => {
    await archiveTopic().expect(204);

    const response = await request(app)
      .post('/api/v1/topics/' + topicId + '/case/submission')
      .set('Authorization', bearer(pendingStudentToken))
      .send({ answerText: 'Jawaban setelah arsip' })
      .expect(404);
    expect(response.body.error.code).toBe('CASE_NOT_FOUND');

    const submissions = await getPool().query<{ count: string }>(
      'SELECT count(*)::text AS count FROM submissions WHERE case_study_id = $1 AND student_id = $2',
      [caseId, pendingStudentId],
    );
    expect(Number(submissions.rows[0]!.count)).toBe(0);

    const archived = await getPool().query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM topics WHERE id = $1',
      [topicId],
    );
    expect(archived.rows[0]!.deleted_at).not.toBeNull();
  });
});
