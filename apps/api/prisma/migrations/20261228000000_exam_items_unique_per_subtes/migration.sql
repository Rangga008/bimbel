-- Soal yang sama boleh dipakai di subtes berbeda dalam satu ujian (misal
-- soal lintas-mapel di try out UTBK). Unik berlaku per subtes: soal yang sama
-- tetap tidak bisa ganda di dalam subtes yang sama.
DROP INDEX IF EXISTS "exam_items_examId_questionId_key";
CREATE UNIQUE INDEX "exam_items_examId_subtesId_questionId_key"
  ON "exam_items"("examId", "subtesId", "questionId");
