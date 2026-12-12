import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { ExamAttemptsService } from './exam-attempts.service';

/**
 * Fase 3c — Auto-submit scheduler untuk exam attempts.
 * PALING KRITIS: scheduled_end_at GLOBAL server-side, auto-submit saat waktu habis.
 *
 * Logic:
 * - Setiap 5 detik, cek semua attempts IN_PROGRESS yang scheduled_end_at-nya sudah lewat
 * - Auto-submit semua attempts tersebut dengan grading
 * - Tidak ada race condition karena menggunakan database transaction
 */
@Injectable()
export class ExamAutoSubmitService implements OnModuleInit, OnModuleDestroy {
  private checkInterval: NodeJS.Timeout | null = null;
  private readonly CHECK_INTERVAL_MS = 5000; // Cek setiap 5 detik

  constructor(
    private readonly prisma: PrismaService,
    private readonly attempts: ExamAttemptsService,
  ) {}

  onModuleInit() {
    // Start scheduler saat module di-init
    this.startScheduler();
  }

  onModuleDestroy() {
    // Stop scheduler saat module di-destroy
    this.stopScheduler();
  }

  private startScheduler() {
    if (this.checkInterval) {
      return; // Already running
    }

    console.log('[ExamAutoSubmit] Starting auto-submit scheduler...');

    // Jalankan check pertama segera
    this.checkAndAutoSubmit();

    // Jalankan check periodic
    this.checkInterval = setInterval(() => {
      this.checkAndAutoSubmit();
    }, this.CHECK_INTERVAL_MS);
  }

  private stopScheduler() {
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
      console.log('[ExamAutoSubmit] Stopped auto-submit scheduler');
    }
  }

  /**
   * Cek dan auto-submit attempts yang sudah melewati scheduled_end_at.
   * Ini adalah logic PALING KRITIS untuk timing global server-side.
   * Fase 3d: skip LOCKED attempts (harus di-unlock manual dulu).
   */
  private async checkAndAutoSubmit() {
    try {
      const now = new Date();

      // Cari semua attempts IN_PROGRESS + LOCKED yang exam-nya sudah selesai
      // (scheduled_end_at < now). Attempt LOCKED ikut di-submit dengan jawaban
      // apa adanya — siswa yang terkunci dan tidak di-unlock sebelum waktu
      // habis tetap dinilai sejauh soal terakhir yang dia jawab.
      const windowCandidates = await this.prisma.examAttempt.findMany({
        where: {
          status: { in: ['IN_PROGRESS', 'LOCKED'] },
          exam: {
            // Tutup attempt yang lewat waktu ATAU yang ujiannya sudah diakhiri
            // manual (ENDED) — tanpa cabang ENDED, attempt yang lolos dari loop
            // endExam (crash di tengah) menggantung selamanya karena jadwal
            // ujian early-end belum lewat.
            OR: [{ scheduledEndAt: { lt: now } }, { status: 'ENDED' }],
          },
        },
        select: { id: true },
      });

      // Batas waktu pengerjaan total per-attempt (durationMinutes) — ujian
      // dengan jadwal berminggu-minggu membuat attempt yang ditinggal siswa
      // menggantung berhari-hari walau jam pengerjaannya sendiri sudah lama
      // habis. Interval tidak bisa dihitung di where Prisma, jadi kandidat
      // dicari lewat SQL. Untuk ujian bersubtes, durationMinutes adalah jumlah
      // durasi seluruh subtes (disinkron server saat ujian ditulis) — batas ini
      // menutup attempt yang ditinggal di tengah/antar subtes.
      const durationExpired = await this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT a.id FROM exam_attempts a
        JOIN exams e ON e.id = a."examId"
        WHERE a.status IN ('IN_PROGRESS', 'LOCKED')
          AND e."durationMinutes" IS NOT NULL
          AND e."durationMinutes" > 0
          AND a."startedAt" + make_interval(mins => e."durationMinutes") < now()
      `;

      // Fetch seragam berdasar gabungan ID — bentuk baris konsisten apa pun
      // sumber kandidatnya.
      const candidateIds = [
        ...new Set([...windowCandidates.map((a) => a.id), ...durationExpired.map((a) => a.id)]),
      ];
      const attemptsToSubmit = candidateIds.length
        ? await this.prisma.examAttempt.findMany({
            where: { id: { in: candidateIds } },
            include: {
              exam: {
                select: { id: true, title: true, scheduledEndAt: true },
              },
            },
          })
        : [];

      if (attemptsToSubmit.length === 0) {
        return; // Tidak ada yang perlu di-submit
      }

      console.log(
        `[ExamAutoSubmit] Found ${attemptsToSubmit.length} attempts to auto-submit`,
      );

      // Auto-submit paralel TAPI terbatas per-batch — ujian besar berakhir
      // bisa menghasilkan ratusan attempt sekaligus; Promise.all tanpa
      // batas akan menghantam DB/connection pool dalam satu ledakan.
      const BATCH = 10;
      for (let i = 0; i < attemptsToSubmit.length; i += BATCH) {
        await Promise.all(
          attemptsToSubmit.slice(i, i + BATCH).map((attempt) =>
            this.autoSubmitAttempt(attempt.id).catch((error) => {
              console.error(
                `[ExamAutoSubmit] Failed to auto-submit attempt ${attempt.id}:`,
                error,
              );
            }),
          ),
        );
      }
    } catch (error) {
      console.error('[ExamAutoSubmit] Error in checkAndAutoSubmit:', error);
    }
  }

  /**
   * Auto-submit single attempt.
   * Menggunakan ExamAttemptsService.autoSubmit yang sudah ada.
   */
  private async autoSubmitAttempt(attemptId: string) {
    const result = await this.attempts.autoSubmit(attemptId);
    console.log(`[ExamAutoSubmit] Auto-submitted attempt ${attemptId}`);
    return result;
  }

  /**
   * Manual trigger untuk testing.
   * Bisa dipanggil dari endpoint admin untuk testing auto-submit.
   */
  async triggerManualCheck() {
    console.log('[ExamAutoSubmit] Manual trigger invoked');
    await this.checkAndAutoSubmit();
    return { success: true, message: 'Auto-submit check triggered' };
  }
}
