-- Ujian kertas (kelas bawah): siswa tidak mengerjakan online — nilai diinput
-- manual per subtes/mapel oleh tutor/admin akademik.
ALTER TABLE "exams" ADD COLUMN "paperBased" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "exam_attempts" ADD COLUMN "manualEntry" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "exam_attempts" ADD COLUMN "manualScores" JSONB;
ALTER TABLE "exam_attempts" ADD COLUMN "scoredById" TEXT;
ALTER TABLE "exam_attempts" ADD COLUMN "scoredAt" TIMESTAMP(3);
ALTER TABLE "exam_attempts" ADD COLUMN "scoreNote" TEXT;
ALTER TABLE "exam_attempts" ADD CONSTRAINT "exam_attempts_scoredById_fkey"
  FOREIGN KEY ("scoredById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
