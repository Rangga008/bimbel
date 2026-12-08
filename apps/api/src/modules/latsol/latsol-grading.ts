import { QuestionType } from '@prisma/client';
import { matchAnswerKey } from '../../common/answer-match';

export type QOpt = { id: string; isCorrect: boolean };
export type QGrade = {
  id: string;
  type: QuestionType;
  points: number | null;
  answerKey: string | null;
  options: QOpt[];
};

/** Penilaian server-side 1 soal latsol (dipakai save per-soal & submit paket). */
export function gradeLatsolQuestion(
  q: QGrade,
  input: { selectedOptionIds?: string[]; textAnswer?: string },
): { isCorrect: boolean | null; score: number; maxScore: number } {
  const maxScore = q.points ?? 1;
  const picked = [...new Set(input.selectedOptionIds ?? [])];
  if (q.type === 'SINGLE_CHOICE' || q.type === 'TRUE_FALSE') {
    const correct = q.options.filter((o) => o.isCorrect).map((o) => o.id);
    const ok = picked.length === 1 && correct.includes(picked[0]);
    return { isCorrect: ok, score: ok ? maxScore : 0, maxScore };
  }
  if (q.type === 'MULTIPLE_CHOICE') {
    const c = new Set(q.options.filter((o) => o.isCorrect).map((o) => o.id));
    const g = new Set(picked);
    const ok = g.size === c.size && [...g].every((id) => c.has(id));
    return { isCorrect: ok, score: ok ? maxScore : 0, maxScore };
  }
  if (q.type === 'TRUE_FALSE_COMPLEX') {
    // Tiap opsi = satu pernyataan; siswa menandai yang Benar. Dinilai
    // per-pernyataan — skor proporsional, pembulatan ke Int terdekat.
    const g = new Set(picked);
    const total = q.options.length;
    const matched = q.options.filter((o) => g.has(o.id) === o.isCorrect).length;
    const score = total ? Math.round((maxScore * matched) / total) : 0;
    return { isCorrect: total > 0 && matched === total, score, maxScore };
  }
  if (q.type === 'SHORT_ANSWER' || q.type === 'ESSAY') {
    // Tanpa kunci: isian singkat/essay menunggu penilaian manual (null).
    // Dengan kunci: numerik setara / teks persis / typo kecil → otomatis benar.
    if (!q.answerKey) return { isCorrect: null, score: 0, maxScore };
    const ok = matchAnswerKey(input.textAnswer ?? '', q.answerKey);
    return { isCorrect: ok, score: ok ? maxScore : 0, maxScore };
  }
  return { isCorrect: null, score: 0, maxScore };
}
