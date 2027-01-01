import { Client } from 'pg';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { getPool } from '../../src/db/client';
import { resetLoginThrottle } from '../../src/lib/login-throttle';
import { closeDb, createClass, createUser, resetDb } from '../helpers/db';
import {
  createEnrollment,
  createTeachingAssignment,
  createTopic,
} from '../helpers/fixtures';
import { bearer, loginAs } from '../helpers/api';

const app = createApp();
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

const LECTURER_LOGIN_ID = '1990010001';
const LECTURER_PASSWORD = 'LecturerPass123';
const STUDENT_LOGIN_ID = '2025000001';
const STUDENT_PASSWORD = 'StudentPass123';
const TOPIC_COUNT = 55;

let lecturerToken: string;
let studentToken: string;
let topicIds: string[];

function listLecturer(page: number, pageSize: number) {
  return request(app)
    .get('/api/v1/lecturer/topics?page=' + page + '&pageSize=' + pageSize)
    .set('Authorization', bearer(lecturerToken));
}

function listStudent(page: number, pageSize: number) {
  return request(app)
    .get('/api/v1/topics?page=' + page + '&pageSize=' + pageSize)
    .set('Authorization', bearer(studentToken));
}

function waitForBlockedRequest(blocker: number, query: string) {
  return vi.waitFor(async () => {
    const result = await getPool().query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'
         AND query ILIKE $2 AND $1 = ANY(pg_blocking_pids(pid))`,
      [blocker, query],
    );
    expect(result.rows).toHaveLength(1);
    return result.rows[0]!.pid;
  }, { interval: 25, timeout: 3_000 });
}

describeDb('topic pagination and reorder', () => {
  beforeEach(async () => {
    await resetDb();
    resetLoginThrottle();
    const classId = await createClass();
    const lecturerId = await createUser({
      loginId: LECTURER_LOGIN_ID,
      password: LECTURER_PASSWORD,
      role: 'LECTURER',
    });
    await createTeachingAssignment(classId, lecturerId);
    const studentId = await createUser({
      loginId: STUDENT_LOGIN_ID,
      password: STUDENT_PASSWORD,
      role: 'STUDENT',
    });
    await createEnrollment(classId, studentId);

    topicIds = [];
    for (let index = 1; index <= TOPIC_COUNT; index += 1) {
      topicIds.push(
        await createTopic({
          classId,
          createdBy: lecturerId,
          title: 'Topik ' + String(index).padStart(2, '0'),
          status: 'PUBLISHED',
          sortOrder: index,
        }),
      );
    }

    const lecturer = await loginAs(app, LECTURER_LOGIN_ID, LECTURER_PASSWORD);
    lecturerToken = lecturer.accessToken;
    const student = await loginAs(app, STUDENT_LOGIN_ID, STUDENT_PASSWORD);
    studentToken = student.accessToken;
    await request(app)
      .post('/api/v1/auth/vark')
      .set('Authorization', bearer(studentToken))
      .send({ vark: 'KINESTHETIC' })
      .expect(200);
  });

  afterAll(async () => {
    await closeDb();
  });

  it('paginates lecturer topics with default page size 20 and reports total', async () => {
    const first = await listLecturer(1, 20).expect(200);
    expect(first.body.data).toHaveLength(20);
    expect(first.body.meta).toEqual({ page: 1, pageSize: 20, total: TOPIC_COUNT });
    expect(first.body.data[0].title).toBe('Topik 01');
    expect(first.body.data[19].title).toBe('Topik 20');

    const third = await listLecturer(3, 20).expect(200);
    expect(third.body.data).toHaveLength(15);
    expect(third.body.data[0].title).toBe('Topik 41');
    expect(third.body.data[14].title).toBe('Topik 55');
  });

  it('caps page size at 100', async () => {
    const all = await listLecturer(1, 100).expect(200);
    expect(all.body.data).toHaveLength(TOPIC_COUNT);
    expect(all.body.meta.total).toBe(TOPIC_COUNT);

    const tooLarge = await listLecturer(1, 101);
    expect(tooLarge.status).toBe(422);
    expect(tooLarge.body.error.code).toBe('VALIDATION_ERROR');
  });

  it.each([
    ['lecturer', listLecturer, TOPIC_COUNT],
    ['student', listStudent, TOPIC_COUNT - 1],
  ] as const)('reads %s items and total from one snapshot even after the last page', async (_, list, total) => {
    await getPool().query("UPDATE topics SET status = 'DRAFT' WHERE id = $1", [topicIds[0]]);
    for (const page of [3, 4]) {
      const query = vi.spyOn(Client.prototype, 'query');
      try {
        const response = await list(page, 20).expect(200);
        expect(response.body.meta.total).toBe(total);
        expect(response.body.data).toHaveLength(page === 3 ? total - 40 : 0);
        const reads = query.mock.calls.filter(([sql]) => /\bFROM\s+topics\b/i.test(String(sql)));
        expect(reads).toHaveLength(1);
      } finally {
        query.mockRestore();
      }
    }
  });

  it('distinguishes an empty class from a class that is no longer active', async () => {
    await getPool().query('UPDATE topics SET deleted_at = now()');
    for (const list of [listLecturer, listStudent]) {
      const empty = await list(1, 20).expect(200);
      expect(empty.body.data).toEqual([]);
      expect(empty.body.meta.total).toBe(0);
    }

    await getPool().query('UPDATE classes SET is_active = false');
    const lecturer = await listLecturer(1, 20).expect(403);
    const student = await listStudent(1, 20).expect(403);
    expect(lecturer.body.error.code).toBe('CLASS_FORBIDDEN');
    expect(student.body.error.code).toBe('NOT_ENROLLED');
  });

  it.each([0, 1000])('avoids temporary slots when order starts at %i and no positions conflict', async (start) => {
    const reorder = () => request(app)
      .patch('/api/v1/lecturer/topics/reorder')
      .set('Authorization', bearer(lecturerToken))
      .send({ topicIds })
      .expect(200);
    await reorder();
    if (start) await getPool().query('UPDATE topics SET sort_order = sort_order + $1', [start]);
    const query = vi.spyOn(Client.prototype, 'query');
    try {
      await reorder();
      const updates = query.mock.calls.filter(([sql]) => /\bUPDATE\s+topics\b/i.test(String(sql)));
      expect(updates.length).toBeLessThanOrEqual(1);
    } finally {
      query.mockRestore();
    }
    const audits = await getPool().query("SELECT metadata FROM audit_logs WHERE action = 'TOPIC_REORDERED'");
    expect(audits.rows).toEqual([{ metadata: { topicIds } }, { metadata: { topicIds } }]);
    const saved = await getPool().query('SELECT id, sort_order FROM topics ORDER BY sort_order');
    expect(saved.rows).toEqual(topicIds.map((id, index) => ({ id, sort_order: index })));
  });

  it('reorders all live topics and students see the saved order', async () => {
    const reversed = [...topicIds].reverse();

    await request(app)
      .patch('/api/v1/lecturer/topics/reorder')
      .set('Authorization', bearer(lecturerToken))
      .send({ topicIds: reversed })
      .expect(200);

    const titleById = new Map(
      topicIds.map((id, index) => [id, 'Topik ' + String(index + 1).padStart(2, '0')]),
    );
    const firstPage = await listStudent(1, 20).expect(200);
    expect(firstPage.body.meta.total).toBe(TOPIC_COUNT);
    expect(firstPage.body.data.map((topic: { title: string }) => topic.title)).toEqual(
      reversed.slice(0, 20).map((id) => titleById.get(id)),
    );

    const secondPage = await listStudent(2, 20).expect(200);
    expect(secondPage.body.data[0].title).toBe('Topik 35');

    const lastPage = await listStudent(3, 20).expect(200);
    expect(lastPage.body.data).toHaveLength(15);
    expect(lastPage.body.data[14].title).toBe('Topik 01');
  });

  it('keeps the complete order when the full list is sent in one reorder', async () => {
    const reversed = [...topicIds].reverse();
    await request(app)
      .patch('/api/v1/lecturer/topics/reorder')
      .set('Authorization', bearer(lecturerToken))
      .send({ topicIds: reversed })
      .expect(200);

    const all = await listStudent(1, 100).expect(200);
    const returnedIds = all.body.data.map((topic: { id: string }) => topic.id);
    expect(returnedIds).toEqual(reversed);
  });

  it('batches validation and updates for a full list with sparse sort positions', async () => {
    await getPool().query('UPDATE topics SET sort_order = 1000000 WHERE id = $1', [topicIds[0]]);
    await getPool().query('UPDATE topics SET sort_order = 2147483647 WHERE id = $1', [topicIds[1]]);
    const reversed = [...topicIds].reverse();
    const submitted = reversed.map((id) => id.toUpperCase());
    const query = vi.spyOn(Client.prototype, 'query');
    try {
      await request(app)
        .patch('/api/v1/lecturer/topics/reorder')
        .set('Authorization', bearer(lecturerToken))
        .send({ topicIds: submitted })
        .expect(200);

      const topicQueries = query.mock.calls.filter(([sql]) =>
        /\b(?:FROM|UPDATE)\s+topics\b/i.test(String(sql)),
      );
      expect(topicQueries).toHaveLength(3);
    } finally {
      query.mockRestore();
    }

    const saved = await getPool().query('SELECT id, sort_order FROM topics ORDER BY sort_order');
    expect(saved.rows).toEqual(reversed.map((id, index) => ({ id, sort_order: index })));
    const audits = await getPool().query(
      "SELECT metadata FROM audit_logs WHERE action = 'TOPIC_REORDERED'",
    );
    expect(audits.rows).toEqual([{ metadata: { topicIds: submitted } }]);
  });

  it('rejects an archived ID without reordering or auditing a partial list', async () => {
    await getPool().query('UPDATE topics SET deleted_at = now() WHERE id = $1', [topicIds[0]]);
    const response = await request(app)
      .patch('/api/v1/lecturer/topics/reorder')
      .set('Authorization', bearer(lecturerToken))
      .send({ topicIds: topicIds.slice(0, -1).reverse() })
      .expect(404);
    expect(response.body.error.code).toBe('TOPIC_NOT_FOUND');
    const saved = await getPool().query('SELECT id FROM topics ORDER BY sort_order');
    expect(saved.rows.map((row) => row.id)).toEqual(topicIds);
    const audits = await getPool().query(
      "SELECT id FROM audit_logs WHERE action = 'TOPIC_REORDERED'",
    );
    expect(audits.rowCount).toBe(0);
  });

  it('serializes opposite reorders and commits both complete audit entries', async () => {
    const orders = [topicIds, [...topicIds].reverse()];
    const responses = await Promise.all(
      orders.map((ids) =>
        request(app)
          .patch('/api/v1/lecturer/topics/reorder')
          .set('Authorization', bearer(lecturerToken))
          .send({ topicIds: ids }),
      ),
    );
    expect(responses.map((response) => response.status)).toEqual([200, 200]);

    const saved = await getPool().query('SELECT id FROM topics ORDER BY sort_order');
    expect(orders).toContainEqual(saved.rows.map((row) => row.id));
    const audits = await getPool().query(
      "SELECT metadata FROM audit_logs WHERE action = 'TOPIC_REORDERED'",
    );
    expect(audits.rows).toHaveLength(2);
    for (const ids of orders) expect(audits.rows).toContainEqual({ metadata: { topicIds: ids } });
  });

  it('appends a new topic after an in-flight reorder has committed', async () => {
    const blocker = await getPool().connect();
    const pending: Promise<request.Response>[] = [];
    const reversed = [...topicIds].reverse();
    try {
      await blocker.query('BEGIN');
      // Pause the reorder on a topic row after it has locked the class.
      const held = await blocker.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid FROM topics WHERE id = $1 FOR UPDATE',
        [topicIds[0]],
      );
      pending.push(Promise.resolve(
        request(app)
          .patch('/api/v1/lecturer/topics/reorder')
          .set('Authorization', bearer(lecturerToken))
          .send({ topicIds: reversed }),
      ));
      const reordering = await waitForBlockedRequest(held.rows[0]!.pid, '%FROM topics%');
      pending.push(Promise.resolve(
        request(app)
          .post('/api/v1/lecturer/topics')
          .set('Authorization', bearer(lecturerToken))
          .send({ title: 'Topik berikutnya' }),
      ));
      await waitForBlockedRequest(reordering, '%FROM classes%');
    } finally {
      // Drain both requests even if the lock assertions failed.
      await blocker.query('ROLLBACK').finally(() => blocker.release());
      await Promise.allSettled(pending);
    }

    const [reordered, created] = await Promise.all(pending);
    expect(reordered!.status).toBe(200);
    expect(created!.status).toBe(201);
    expect(created!.body.data.sortOrder).toBe(TOPIC_COUNT);
    const saved = await getPool().query('SELECT id FROM topics ORDER BY sort_order');
    expect(saved.rows.map((row) => row.id)).toEqual([...reversed, created!.body.data.id]);
  }, 15_000);

  it('rejects an incomplete reorder list', async () => {
    const response = await request(app)
      .patch('/api/v1/lecturer/topics/reorder')
      .set('Authorization', bearer(lecturerToken))
      .send({ topicIds: topicIds.slice(0, TOPIC_COUNT - 1) });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('TOPIC_ORDER_INCOMPLETE');
    expect(response.body.error.message).toBe(
      'Daftar urutan harus memuat seluruh topik aktif.',
    );

    const first = await listLecturer(1, 20).expect(200);
    expect(first.body.data[0].title).toBe('Topik 01');
  });

  it('rejects a duplicate id inside the reorder list', async () => {
    const duplicated = [...topicIds];
    duplicated[0] = duplicated[1]!;

    const response = await request(app)
      .patch('/api/v1/lecturer/topics/reorder')
      .set('Authorization', bearer(lecturerToken))
      .send({ topicIds: duplicated });

    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a reused topic slot even if the UUID has different casing', async () => {
    const ids = topicIds.slice(0, -1);
    const id = ids.find((value) => value !== value.toUpperCase())!;
    const response = await request(app)
      .patch('/api/v1/lecturer/topics/reorder')
      .set('Authorization', bearer(lecturerToken))
      .send({ topicIds: [...ids, id.toUpperCase()] })
      .expect(422);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    const saved = await getPool().query('SELECT id FROM topics ORDER BY sort_order');
    expect(saved.rows.map((row) => row.id)).toEqual(topicIds);
  });
});
