-- Reparasi penilaian tipe exact-match (keputusan kebijakan 19 Des 2026).
-- Dua sumber inflasi historis:
--  (a) TRUE_FALSE_COMPLEX dinilai proporsional+pembulatan Int — cocok 2/3
--      pernyataan pada soal 1 poin → round(0,67)=1 poin penuh untuk jawaban
--      yang salah. Kebijakan baru: semua-atau-tidak sama sekali.
--  (b) Soal yang bertipe TRUE_FALSE_COMPLEX saat dinilai lalu berubah tipe
--      (mis. re-import menjadi MULTIPLE_CHOICE) menyisakan skor proporsional
--      pada jawaban yang di aturan sekarang seharusnya 0.
-- Untuk keempat tipe exact-match, isCorrect=false memang tidak boleh berskor.
-- Langkah: (1) nolkan skor jawaban salah, (2) hitung ulang total attempt.

-- 1) Ujian — nolkan skor jawaban SALAH di semua tipe exact-match.
UPDATE exam_answers ea
SET score = 0
FROM questions q
WHERE q.id = ea."questionId"
  AND q.type IN ('SINGLE_CHOICE','MULTIPLE_CHOICE','TRUE_FALSE','TRUE_FALSE_COMPLEX')
  AND ea."isCorrect" = false
  AND ea.score > 0;

-- 2) Ujian — total attempt SUBMITTED dihitung ulang dari jumlah skor jawaban
--    (no-op bila sudah konsisten; menangkap semua yang terimbas langkah 1).
UPDATE exam_attempts a
SET score = COALESCE((
  SELECT SUM(ea.score) FROM exam_answers ea WHERE ea."attemptId" = a.id
), 0)
WHERE a.status = 'SUBMITTED'
  AND EXISTS (
    SELECT 1 FROM exam_answers ea
    JOIN questions q ON q.id = ea."questionId"
    WHERE ea."attemptId" = a.id
      AND q.type IN ('SINGLE_CHOICE','MULTIPLE_CHOICE','TRUE_FALSE','TRUE_FALSE_COMPLEX')
  );

-- 3) Latsol — nolkan skor jawaban SALAH di semua tipe exact-match.
UPDATE latsol_answers la
SET score = 0
FROM questions q
WHERE q.id = la."questionId"
  AND q.type IN ('SINGLE_CHOICE','MULTIPLE_CHOICE','TRUE_FALSE','TRUE_FALSE_COMPLEX')
  AND la."isCorrect" = false
  AND la.score > 0;

-- 4) Latsol — total attempt dihitung ulang.
UPDATE latsol_attempts a
SET score = COALESCE((
  SELECT SUM(la.score) FROM latsol_answers la WHERE la."attemptId" = a.id
), 0)
WHERE EXISTS (
  SELECT 1 FROM latsol_answers la
  JOIN questions q ON q.id = la."questionId"
  WHERE la."attemptId" = a.id
    AND q.type IN ('SINGLE_CHOICE','MULTIPLE_CHOICE','TRUE_FALSE','TRUE_FALSE_COMPLEX')
);
