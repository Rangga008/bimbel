// Regression test kebijakan penilaian semua-atau-tidak sama sekali untuk
// TRUE_FALSE_COMPLEX (keputusan 19 Des 2026). Sebelumnya skor proporsional
// dibulatkan ke Int: cocok 2/3 pernyataan pada soal 1 poin → round(0,67)=1
// poin penuh untuk jawaban salah — menginflasi 709 jawaban di produksi.
import { gradeLatsolQuestion, QGrade } from './latsol-grading';

function tfComplex(trueIds: string[], points = 1): QGrade {
  // 3 pernyataan: yang di-true-kan sesuai trueIds, sisanya false-keyed.
  const allIds = ['s1', 's2', 's3'];
  return {
    id: 'q1',
    type: 'TRUE_FALSE_COMPLEX',
    points,
    answerKey: null,
    options: allIds.map((id) => ({ id, isCorrect: trueIds.includes(id) })),
  };
}

describe('gradeLatsolQuestion — TRUE_FALSE_COMPLEX semua-atau-tidak', () => {
  it('semua pernyataan cocok → poin penuh dan benar', () => {
    // kunci: s1 benar, s2 salah, s3 benar → siswa menandai benar hanya s1,s3
    const g = gradeLatsolQuestion(tfComplex(['s1', 's3']), {
      selectedOptionIds: ['s1', 's3'],
    });
    expect(g.isCorrect).toBe(true);
    expect(g.score).toBe(1);
  });

  it('cocok 2/3 pernyataan → NOL, bukan pembulatan poin penuh (bug lama)', () => {
    // siswa menandai s1 saja — s3 yang harusnya benar tidak ditandai → 2/3 cocok
    const g = gradeLatsolQuestion(tfComplex(['s1', 's3']), {
      selectedOptionIds: ['s1'],
    });
    expect(g.isCorrect).toBe(false);
    expect(g.score).toBe(0);
  });

  it('kelebihan menandai → NOL', () => {
    const g = gradeLatsolQuestion(tfComplex(['s1', 's3']), {
      selectedOptionIds: ['s1', 's2', 's3'],
    });
    expect(g.isCorrect).toBe(false);
    expect(g.score).toBe(0);
  });

  it('tidak menandai apa pun pada soal dengan pernyataan true-keyed → NOL', () => {
    const g = gradeLatsolQuestion(tfComplex(['s1']), {
      selectedOptionIds: [],
    });
    expect(g.isCorrect).toBe(false);
    expect(g.score).toBe(0);
  });

  it('soal multi-poin: benar penuh = poin penuh, salah = 0 (tanpa fraksi)', () => {
    const benar = gradeLatsolQuestion(tfComplex(['s1', 's3'], 5), {
      selectedOptionIds: ['s1', 's3'],
    });
    expect(benar.score).toBe(5);
    const salah = gradeLatsolQuestion(tfComplex(['s1', 's3'], 5), {
      selectedOptionIds: ['s1'],
    });
    expect(salah.score).toBe(0);
  });

  it('MULTIPLE_CHOICE tetap exact-match (tidak berubah)', () => {
    const q: QGrade = {
      id: 'q2',
      type: 'MULTIPLE_CHOICE',
      points: 1,
      answerKey: null,
      options: [
        { id: 'a', isCorrect: true },
        { id: 'b', isCorrect: true },
        { id: 'c', isCorrect: false },
      ],
    };
    expect(gradeLatsolQuestion(q, { selectedOptionIds: ['a', 'b'] }).score).toBe(1);
    expect(gradeLatsolQuestion(q, { selectedOptionIds: ['a'] }).score).toBe(0);
    expect(gradeLatsolQuestion(q, { selectedOptionIds: ['a', 'b', 'c'] }).score).toBe(0);
  });
});
