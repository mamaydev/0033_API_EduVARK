import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { getPool } from '../../src/db/client';
import { resetLoginThrottle } from '../../src/lib/login-throttle';
import { bearer, loginAs } from '../helpers/api';
import {
  activeSessionCount,
  closeDb,
  createAdmin,
  createClass,
  resetDb,
  TEST_ADMIN_LOGIN_ID,
} from '../helpers/db';

const api = '/api/v1';

afterAll(closeDb);

// Exercise the same records across all three roles. Only the initial class and
// its administrator are seeded directly. Every subsequent change goes through HTTP.
it.runIf(process.env.DATABASE_URL)(
  'keeps Visual feedback and a final Kinesthetic grade distinct through VARK and enrollment changes',
  async () => {
    const app = createApp();
    const client = (accessToken: string) => request.agent(app).set('Authorization', bearer(accessToken));
    resetLoginThrottle();
    await resetDb();
    await createClass();
    const password = randomUUID();
    const adminId = await createAdmin({ password });
    const admin = client((await loginAs(app, TEST_ADMIN_LOGIN_ID, password)).accessToken);

    async function onboard(role: 'LECTURER' | 'STUDENT', loginId: string) {
      const temporaryPassword = randomUUID();
      const created = await admin.post(api + '/admin/users')
        .send({ loginId, role, fullName: 'IBD ' + role, temporaryPassword })
        .expect(201);
      expect(created.body.data).toMatchObject({ role, mustChangePassword: true });
      const initial = client((await loginAs(app, loginId, temporaryPassword)).accessToken);
      const blocked = await initial.get(api + '/topics').expect(403);
      expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
      const newPassword = randomUUID();
      await initial.post(api + '/auth/change-password')
        .send({ currentPassword: temporaryPassword, newPassword, confirmPassword: newPassword })
        .expect(204);
      const id: string = created.body.data.id;
      expect(await activeSessionCount(id)).toBe(0);
      const session = await loginAs(app, loginId, newPassword);
      expect(session.user.id).toBe(id);
      return { id, session, enrollmentId: created.body.data.enrollmentId as string | null };
    }

    const lecturer = await onboard('LECTURER', '1990000011');
    const student = await onboard('STUDENT', '2025000011');
    const teacher = client(lecturer.session.accessToken);
    const learner = client(student.session.accessToken);
    expect(student.session.varkRequired).toBe(true);
    await learner.get(api + '/topics').expect(428);
    await learner.post(api + '/auth/vark').send({ vark: 'VISUAL' }).expect(200);

    const topic = await teacher.post(api + '/lecturer/topics').send({ title: 'Kunci utama' }).expect(201);
    const topicId: string = topic.body.data.id;
    const manage = api + '/lecturer/topics/' + topicId;
    const study = api + '/topics/' + topicId;
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
    const file = await teacher.post(manage + '/materials/file')
      .field('title', 'Diagram tabel')
      .field('vark', 'VISUAL')
      .attach('file', pdf, { filename: 'diagram.pdf', contentType: 'application/pdf' })
      .expect(201);
    const assignment = await teacher.put(manage + '/case')
      .send({ instructions: 'Tentukan kunci utama.', deadlineAt: new Date(Date.now() + 86_400_000) })
      .expect(200);
    await teacher.post(manage + '/publish').expect(200);
    const topics = await learner.get(api + '/topics').expect(200);
    expect(topics.body.data).toMatchObject([{ id: topicId, status: 'PUBLISHED', materialAvailable: true }]);
    const contentUrl = api + '/materials/' + file.body.data.id + '/content';
    const materials = await learner.get(study + '/materials').expect(200);
    expect(materials.body.data).toMatchObject([{ kind: 'FILE', contentUrl }]);
    await learner.get(contentUrl)
      .expect(200)
      .expect('Content-Length', String(pdf.length))
      .expect('Cache-Control', 'no-store');
    await learner.put(study + '/feedback').send({ value: 0 }).expect(200);

    await learner.post(api + '/auth/vark').send({ vark: 'KINESTHETIC' }).expect(200);
    const refreshed = await request(app).post(api + '/auth/refresh')
      .send({ refreshToken: student.session.refreshToken })
      .expect(200);
    const kinesthetic = client(refreshed.body.data.accessToken);
    await kinesthetic.get(contentUrl).expect(403);
    const task = await kinesthetic.get(study + '/case').expect(200);
    expect(task.body.data).toMatchObject({ id: assignment.body.data.id, status: 'BELUM_MENGUMPULKAN' });
    const submitted = await kinesthetic.post(study + '/case/submission')
      .send({ answerText: 'Kolom nama.' })
      .expect(201);
    const submissionId: string = submitted.body.data.submissionId;
    const submissions = await teacher.get(api + '/lecturer/cases/' + task.body.data.id + '/submissions')
      .expect(200);
    expect(submissions.body.data).toMatchObject([
      { studentId: student.id, submissionId, status: 'MENUNGGU_PENILAIAN', score: null },
    ]);

    const analytics = api + '/lecturer/analytics/topics/' + topicId;
    const before = await teacher.get(analytics).expect(200);
    expect(before.body.data).toMatchObject({
      respondentCount: 1, mean: 0,
      students: [{ studentId: student.id, feedback: { VISUAL: 0, AURAL: null, READ_WRITE: null } }],
      kinesthetic: { assessedCount: 0, meanScore: null },
    });
    const detail = api + '/submissions/' + submissionId;
    await teacher.post(detail + '/assessment').send({ score: 0, comment: 'Nama dapat sama.' }).expect(201);
    const graded = await kinesthetic.get(detail).expect(200);
    expect(graded.body.data).toMatchObject({ status: 'SUDAH_DINILAI', score: 0 });
    await admin.patch(api + '/admin/enrollments/' + student.enrollmentId)
      .send({ status: 'LEFT' })
      .expect(200);
    const left = await kinesthetic.get(detail).expect(403);
    expect(left.body.error.code).toBe('ENROLLMENT_INACTIVE');
    const after = await teacher.get(analytics).expect(200);
    expect(after.body.data.kinesthetic).toMatchObject({ assessedCount: 1, meanScore: 0 });

    for (const user of [kinesthetic, teacher, admin]) {
      await user.post(api + '/auth/logout').expect(204);
    }
    for (const userId of [student.id, lecturer.id, adminId]) {
      expect(await activeSessionCount(userId)).toBe(0);
    }
    const audit = await getPool().query<{ actor_id: string; action: string }>(
      'SELECT actor_id, action FROM audit_logs',
    );
    expect(audit.rows).toEqual(expect.arrayContaining([
      { actor_id: adminId, action: 'ENROLLMENT_LEFT' },
      { actor_id: student.id, action: 'FEEDBACK_SAVED' },
      { actor_id: student.id, action: 'VARK_UPDATED' },
      { actor_id: student.id, action: 'SUBMISSION_CREATED' },
      { actor_id: lecturer.id, action: 'ASSESSMENT_CREATED' },
    ]));
  },
  30_000,
);
