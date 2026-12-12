-- Sinkronisasi durasi total ujian bersubtes = jumlah durasi seluruh subtesnya.
-- durationMinutes kini DITEGAKKAN sebagai batas waktu duduk total per-attempt
-- (scheduler auto-submit + penolakan jawaban), sehingga angka lama yang diisi
-- asal (dulu hanya untuk tampilan) harus dirapikan — kalau tidak, siswa bisa
-- kepotong sebelum waktu subtesnya sendiri habis (total < jumlah subtes)
-- atau zombie attempt tetap menggantung (total terlalu besar).
UPDATE exams e
SET "durationMinutes" = sub.total
FROM (
  SELECT "examId", SUM("durationMinutes") AS total
  FROM exam_subtes
  GROUP BY "examId"
) sub
WHERE sub."examId" = e.id
  AND e."durationMinutes" IS DISTINCT FROM sub.total;
