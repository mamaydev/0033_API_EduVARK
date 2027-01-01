import type { PoolClient } from 'pg';
import type { VarkType } from '../../types/auth';

export type FeedbackCategory = 'VISUAL' | 'AURAL' | 'READ_WRITE';

export interface TopicClassRow {
  class_id: string;
}

export interface ClassStudentRow {
  student_id: string;
  full_name: string;
  login_id: string;
  vark_type: VarkType | null;
  visual: number | null;
  aural: number | null;
  read_write: number | null;
  latest_origin: FeedbackCategory | null;
}

export async function findTopicClass(
  client: PoolClient,
  topicId: string,
): Promise<TopicClassRow | null> {
  const result = await client.query<TopicClassRow>(
    `
      SELECT class_id
      FROM topics
      WHERE id = $1 AND deleted_at IS NULL
    `,
    [topicId],
  );
  return result.rows[0] ?? null;
}

export async function isLecturerForClass(
  client: PoolClient,
  classId: string,
  lecturerId: string,
): Promise<boolean> {
  const result = await client.query(
    `
      SELECT 1
      FROM teaching_assignments
      WHERE class_id = $1 AND lecturer_id = $2
      LIMIT 1
    `,
    [classId, lecturerId],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * FR-029–031. One row per active student. The unique feedback triple guarantees
 * at most one value per origin. Preserve the old Date millisecond resolution
 * and VISUAL, AURAL, READ_WRITE tie order when finding the latest origin.
 */
export async function listClassStudents(
  client: PoolClient,
  input: { classId: string; studentId: string | null; topicId: string },
): Promise<ClassStudentRow[]> {
  const result = await client.query<ClassStudentRow>(
    `
      SELECT
        u.id AS student_id, u.full_name, u.login_id, u.vark_type,
        max(f.value) FILTER (WHERE f.vark_type = 'VISUAL') AS visual,
        max(f.value) FILTER (WHERE f.vark_type = 'AURAL') AS aural,
        max(f.value) FILTER (WHERE f.vark_type = 'READ_WRITE') AS read_write,
        (array_agg(f.vark_type ORDER BY date_trunc('milliseconds', f.updated_at) DESC,
          CASE f.vark_type WHEN 'VISUAL' THEN 1 WHEN 'AURAL' THEN 2 ELSE 3 END))[1] AS latest_origin
      FROM enrollments e
      JOIN users u ON u.id = e.student_id AND u.status = 'ACTIVE'
      LEFT JOIN feedback f ON f.student_id = u.id AND f.topic_id = $3
      WHERE e.class_id = $1
        AND e.status = 'ACTIVE'
        AND ($2::uuid IS NULL OR u.id = $2)
      GROUP BY u.id
      ORDER BY u.full_name, u.id
    `,
    [input.classId, input.studentId, input.topicId],
  );
  return result.rows;
}

interface KinestheticSummary {
  assessed_count: number;
  score_total: number;
  not_submitted_count: number;
}

/**
 * FR-032. Scores include all final assessments, even after enrollment LEFT.
 * Only the compatibility count of missing submissions uses current membership.
 */
export async function getKinestheticSummary(
  client: PoolClient,
  input: { topicId: string; classId: string },
): Promise<KinestheticSummary> {
  const result = await client.query<KinestheticSummary>(
    `
      WITH active_case AS (
        SELECT id FROM case_studies WHERE topic_id = $1 AND deleted_at IS NULL
      )
      SELECT count(*)::int AS assessed_count,
             COALESCE(sum(a.score), 0)::float8 AS score_total,
             (
               SELECT count(*)::int
               FROM enrollments e
               JOIN users u ON u.id = e.student_id AND u.status = 'ACTIVE'
               WHERE e.class_id = $2 AND e.status = 'ACTIVE' AND u.vark_type = 'KINESTHETIC'
                 AND NOT EXISTS (
                   SELECT 1 FROM active_case c
                   JOIN submissions s ON s.case_study_id = c.id
                   WHERE s.student_id = u.id
                 )
             ) AS not_submitted_count
      FROM active_case cs
      JOIN submissions sub ON sub.case_study_id = cs.id
      JOIN assessments a ON a.submission_id = sub.id
    `,
    [input.topicId, input.classId],
  );
  return result.rows[0]!;
}
