-- Feedback per sesi pertemuan — berjalan berdampingan dengan feedback mingguan.
CREATE TABLE "session_feedback_entries" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "authorUserId" TEXT NOT NULL,
    "authorRole" "FeedbackAuthorRole" NOT NULL,
    "parentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "session_feedback_entries_pkey" PRIMARY KEY ("id")
);

-- Satu entri per siswa per sesi (upsert menimpa siapa pun pengisinya).
CREATE UNIQUE INDEX "session_feedback_entries_sessionId_studentId_key" ON "session_feedback_entries"("sessionId", "studentId");
CREATE INDEX "session_feedback_entries_studentId_idx" ON "session_feedback_entries"("studentId");

ALTER TABLE "session_feedback_entries" ADD CONSTRAINT "session_feedback_entries_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "session_feedback_entries" ADD CONSTRAINT "session_feedback_entries_studentId_fkey" FOREIGN KEY ("studentId") REFERENCES "students"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "session_feedback_entries" ADD CONSTRAINT "session_feedback_entries_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "session_feedback_entries" ADD CONSTRAINT "session_feedback_entries_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "parents"("id") ON DELETE SET NULL ON UPDATE CASCADE;
