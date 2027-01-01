import { withTransaction } from '../../db/transaction';
import { forbidden, notFound } from '../../lib/errors';
import * as repo from './analytics.repository';

export type FeedbackCategory = repo.FeedbackCategory;

export interface HistogramBucket {
  bucket: string;
  count: number;
}

export interface StudentFeedback {
  studentId: string;
  fullName: string;
  loginId: string;
  /**
   * Kategori asal yang relevan untuk baris ini.
   * - Jika `category` filter diisi: kategori tersebut bila mahasiswa punya nilai
   *   tersimpan pada kategori itu, selain itu `null`.
   * - Jika tanpa filter: kategori asal nilai feedback terbaru, atau `null` bila
   *   mahasiswa belum pernah memberi feedback pada topik ini.
   *
   * Nilai `null` berarti "belum memberi feedback" dan TIDAK sama dengan 0%.
   */
  vark: FeedbackCategory | null;
  /** Semua kategori asal yang memiliki nilai feedback tersimpan pada topik ini. */
  originCategories: FeedbackCategory[];
  /** Nilai feedback terbaru per kategori asal; `null` = belum memberi feedback. */
  feedback: Record<FeedbackCategory, number | null>;
}

export interface TopicAnalytics {
  topicId: string;
  category: FeedbackCategory | null;
  studentId: string | null;
  respondentCount: number;
  mean: number | null;
  histogram: HistogramBucket[];
  notRespondedCount: number;
  aggregation: string;
  definitions: Record<string, string>;
  kinesthetic: {
    assessedCount: number;
    meanScore: number | null;
    notSubmittedCount: number;
  };
  students: StudentFeedback[];
}

const CATEGORIES: FeedbackCategory[] = ['VISUAL', 'AURAL', 'READ_WRITE'];
const BUCKETS = ['0-20', '21-40', '41-60', '61-80', '81-100'];

const AGGREGATION_DEFINITION =
  'Rerata aritmetika feedback terbaru per mahasiswa-topik-kategori (Visual/Audio/Read-Write). ' +
  'Mahasiswa tanpa feedback tidak dihitung sebagai nilai 0%.';

const DEFINITIONS: Record<string, string> = {
  respondentCount:
    'Jumlah mahasiswa yang memiliki nilai feedback tersimpan pada cakupan filter.',
  notRespondedCount:
    'Field kompatibilitas dengan definisi existing: jumlah mahasiswa pada populasi respons ' +
    '(enrollment ACTIVE di kelas, memiliki feedback untuk filter ATAU sesi aktif terakhir ' +
    'Visual/Audio/Read-Write yang cocok filter) yang belum memiliki feedback pada filter itu. ' +
    'Sesi Kinesthetic tidak masuk populasi ini. Berbeda dari nilai 0%; FR-048 (status individu) terpisah.',
  mean:
    'Rerata nilai feedback pada cakupan filter. Nilai 0% tetap dihitung; mahasiswa tanpa feedback tidak.',
  kinestheticAssessedCount:
    'Jumlah seluruh penilaian final Kinesthetic yang tersimpan pada studi kasus topik ini, ' +
    'termasuk setelah logout, pergantian VARK, dan enrollment LEFT.',
  kinestheticMeanScore:
    'Rerata seluruh nilai final Kinesthetic pada studi kasus topik ini; tidak digabung dengan feedback V/A/R.',
  kinestheticNotSubmittedCount:
    'Field kompatibilitas: jumlah mahasiswa bersesi Kinesthetic aktif yang belum mengirim ' +
    'jawaban studi kasus topik ini. Bukan status individu FR-048.',
};

function bucketIndex(value: number): number {
  if (value <= 20) return 0;
  if (value <= 40) return 1;
  if (value <= 60) return 2;
  if (value <= 80) return 3;
  return 4;
}

function roundedMean(total: number, count: number): number | null {
  return count === 0 ? null : Math.round((total / count) * 100) / 100;
}

export async function getTopicAnalytics(
  topicId: string,
  lecturerId: string,
  category: FeedbackCategory | null,
  studentId: string | null,
): Promise<TopicAnalytics> {
  return withTransaction(async (client) => {
    const topic = await repo.findTopicClass(client, topicId);
    if (!topic) {
      throw notFound('TOPIC_NOT_FOUND', 'Topik tidak ditemukan.');
    }

    const allowed = await repo.isLecturerForClass(client, topic.class_id, lecturerId);
    if (!allowed) {
      throw forbidden('CLASS_FORBIDDEN', 'Anda bukan dosen kelas ini.');
    }

    const population = await repo.listClassStudents(client, {
      classId: topic.class_id,
      topicId,
      studentId,
    });
    if (studentId && population.length === 0) {
      throw notFound('STUDENT_NOT_FOUND', 'Mahasiswa tidak ditemukan di kelas ini.');
    }

    const histogram = BUCKETS.map((bucket) => ({ bucket, count: 0 }));
    let respondentCount = 0;
    let notRespondedCount = 0;
    let total = 0;
    let valueCount = 0;
    const students: StudentFeedback[] = population.map((student) => {
      const feedback = {
        VISUAL: student.visual,
        AURAL: student.aural,
        READ_WRITE: student.read_write,
      };
      const originCategories: FeedbackCategory[] = [];
      let responded = false;
      for (const origin of CATEGORIES) {
        const value = feedback[origin];
        if (value === null) continue;
        originCategories.push(origin);
        if (category && category !== origin) continue;
        responded = true;
        total += value;
        valueCount++;
        histogram[bucketIndex(value)]!.count++;
      }

      // Every respondent belongs to the legacy population. Among the rest,
      // only students whose current preference matches this filter count.
      const preference = student.vark_type;
      if (responded) {
        respondentCount++;
      } else if (preference && preference !== 'KINESTHETIC' && (!category || preference === category)) {
        notRespondedCount++;
      }
      return {
        studentId: student.student_id,
        fullName: student.full_name,
        loginId: student.login_id,
        vark: category ? (responded ? category : null) : student.latest_origin,
        originCategories,
        feedback,
      };
    });

    const summary = await repo.getKinestheticSummary(client, { topicId, classId: topic.class_id });
    return {
      topicId,
      category,
      studentId,
      respondentCount,
      mean: roundedMean(total, valueCount),
      histogram,
      notRespondedCount,
      aggregation: AGGREGATION_DEFINITION,
      definitions: DEFINITIONS,
      kinesthetic: {
        assessedCount: summary.assessed_count,
        meanScore: roundedMean(summary.score_total, summary.assessed_count),
        notSubmittedCount: summary.not_submitted_count,
      },
      students,
    };
  });
}
