import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { matchAnswerKey } from '../../common/answer-match';
import { ensureStudentProfile } from '../../common/utils/student-profile';
import { AuditService } from '../../common/audit/audit.service';
import { TutorScopeService } from '../../common/tutor-scope/tutor-scope.service';
import { PhoneVerificationService } from '../../common/phone-verification/phone-verification.service';
import { ExamsService } from '../exams/exams.service';
import { PointTransactionsService } from '../point-transactions/point-transactions.service';
import { POINT_AWARD_QUEUE } from '../point-transactions/point-award.consumer';
import { QueueService } from '../../common/queue/queue.service';
import { SaveExamAnswerDto, SaveManualScoresDto, SubmitExamDto } from './dto/exam-attempt.dto';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';

/**
 * Fase 3c — Exam attempts management.
 * Autosave jawaban, manual submit, dan auto-submit via scheduler.
 * Timing global server-side: waktu dihitung dari scheduled_start_at/end_at.
 */
@Injectable()
export class ExamAttemptsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly exams: ExamsService,
    private readonly pointTransactions: PointTransactionsService,
    private readonly queue: QueueService,
    private readonly audit: AuditService,
    private readonly phoneVerification: PhoneVerificationService,
    private readonly tutorScope: TutorScopeService,
  ) {}

  async requireStudent(userId: string) {
    return ensureStudentProfile(this.prisma, userId);
  }

  /**
   * Mulai attempt ujian.
   * Validasi: ujian PUBLISHED, waktu dalam range, belum ada attempt IN_PROGRESS.
   */
  async start(userId: string, examId: string, actor?: AuthenticatedUser) {
    const student = await this.requireStudent(userId);
    // Mulai ujian butuh nomor HP terverifikasi — akun daftar-mandiri
    // (mis. siswa luar via kode/token) harus membuktikan nomornya dulu.
    await this.phoneVerification.assertVerified(userId);

    // Get exam with validation (throw bila tidak valid untuk siswa)
    await this.exams.getForStudent(examId, actor);

    // Satu siswa = satu attempt per ujian. Attempt kedua hanya bisa dibuat
    // setelah attempt lama di-reset (dihapus) oleh pengawas/admin.
    const existing = await this.prisma.examAttempt.findFirst({
      where: { examId, studentId: student.id },
      orderBy: { startedAt: 'desc' },
    });
    if (existing?.status === 'IN_PROGRESS') {
      throw new BadRequestException(
        'Anda sudah memiliki attempt yang sedang berjalan untuk ujian ini — lanjutkan dari daftar ujian.',
      );
    }
    if (existing) {
      throw new BadRequestException(
        'Anda sudah mengerjakan ujian ini. Hubungi pengawas/admin untuk mereset sesi bila perlu mengulang.',
      );
    }

    // Calculate maxScore from exam items
    const items = await this.prisma.examItem.findMany({
      where: { examId },
      orderBy: { sortOrder: 'asc' },
      include: { question: { select: { points: true } } },
    });
    const maxScore = items.reduce(
      (sum, item) => sum + (item.points || item.question.points || 1),
      0,
    );

    // Acak urutan soal per attempt — disimpan di questionOrder supaya
    // refresh, unlock/resume, dan hasil akhir konsisten. Ujian bersubtes:
    // acak hanya di dalam tiap subtes (urutan subtes tidak ikut teracak).
    const examFlags = await this.prisma.exam.findUnique({
      where: { id: examId },
      select: {
        shuffleQuestions: true,
        subtes: { orderBy: { sortOrder: 'asc' }, select: { id: true } },
      },
    });
    let questionOrder: string[] | undefined;
    if (examFlags?.shuffleQuestions) {
      const shuffled = (arr: typeof items) => {
        const a = [...arr];
        for (let i = a.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [a[i], a[j]] = [a[j], a[i]];
        }
        return a;
      };
      questionOrder = [];
      if (examFlags.subtes.length) {
        for (const st of examFlags.subtes) {
          questionOrder.push(
            ...shuffled(items.filter((it) => it.subtesId === st.id)).map(
              (it) => it.questionId,
            ),
          );
        }
        // Soal tanpa subtes (jarang) tetap di akhir, ikut teracak.
        questionOrder.push(
          ...shuffled(items.filter((it) => !it.subtesId)).map((it) => it.questionId),
        );
      } else {
        questionOrder.push(...shuffled(items).map((it) => it.questionId));
      }
    }

    // @@unique(examId, studentId) menjaga invariant atomik — dua request
    // paralel yang sama-sama lolos cek di atas tetap hanya menghasilkan
    // satu attempt; yang kalah race dapat P2002 → pesan ramah.
    try {
      return await this.prisma.examAttempt.create({
        data: {
          examId,
          studentId: student.id,
          maxScore,
          status: 'IN_PROGRESS',
          ...(questionOrder ? { questionOrder } : {}),
        },
        include: {
          exam: {
            select: {
              id: true,
              title: true,
              scheduledStartAt: true,
              scheduledEndAt: true,
            },
          },
        },
      });
    } catch (e) {
      if (
        typeof e === 'object' &&
        e !== null &&
        (e as { code?: string }).code === 'P2002'
      ) {
        throw new BadRequestException(
          'Anda sudah mengerjakan ujian ini. Hubungi pengawas/admin untuk mereset sesi bila perlu mengulang.',
        );
      }
      throw e;
    }
  }

  /**
   * Get attempt detail for student (with current answers).
   * Fase 3d: include proctoring status fields.
   * Fase 3e: result release lock - hanya kirim detail jawaban setelah scheduled_end_at terlewati.
   */
  async getAttemptDetail(userId: string, attemptId: string) {
    const student = await this.requireStudent(userId);
    // Pre-check ringan: attempt yang tertinggal IN_PROGRESS/LOCKED padahal
    // ujiannya sudah berakhir diselesaikan di sini (fallback bila scheduler
    // belum sempat jalan) — tanpa ini hasil tidak pernah dirilis.
    const pre = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      select: {
        studentId: true,
        status: true,
        exam: { select: { status: true, scheduledEndAt: true } },
      },
    });
    if (!pre || pre.studentId !== student.id) {
      throw new NotFoundException('Attempt tidak ditemukan.');
    }
    const finished =
      pre.exam.status === 'ENDED' ||
      Date.now() >= pre.exam.scheduledEndAt.getTime();
    if (['IN_PROGRESS', 'LOCKED'].includes(pre.status) && finished) {
      await this.autoSubmit(attemptId);
    }

    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      select: {
        id: true,
        examId: true,
        studentId: true,
        status: true,
        score: true,
        maxScore: true,
        startedAt: true,
        submittedAt: true,
        lateByMs: true,
        violationCount: true,
        lockedAt: true,
        lockedBy: true,
        lockedReason: true,
        unlockedAt: true,
        unlockedBy: true,
        questionOrder: true,
        exam: {
          select: {
            id: true,
            title: true,
            status: true,
            scheduledStartAt: true,
            scheduledEndAt: true,
            durationMinutes: true,
            proctoringEnabled: true,
            showResultImmediately: true,
            subtes: {
              orderBy: { sortOrder: 'asc' as const },
              select: { id: true, name: true, durationMinutes: true, sortOrder: true },
            },
          },
        },
        subtesStates: {
          select: { subtesId: true, startedAt: true, submittedAt: true },
        },
      },
    });
    if (!attempt || attempt.studentId !== student.id) {
      throw new NotFoundException('Attempt tidak ditemukan.');
    }

    // Self-heal: tutup state subtes terbuka yang durasinya sudah lewat.
    // State ini bisa menggantung (attempt ke-lock saat subtes habis, atau
    // client crash sebelum POST submit) — tanpa ini siswa dilempar kembali
    // ke subtes basi, jawabannya ditolak, dan subtes berikutnya terblokir.
    if (attempt.status !== 'SUBMITTED' && attempt.exam.subtes.length > 0) {
      const healed = await this.closeExpiredSubtes(attemptId);
      if (healed.size > 0) {
        const healedAt = new Date();
        attempt.subtesStates = attempt.subtesStates.map((st) =>
          healed.has(st.subtesId) ? { ...st, submittedAt: healedAt } : st,
        );
      }
    }

    // Hasil: mode "langsung lihat" → rilis segera setelah submit; mode
    // default → tunggu jadwal berakhir ATAU pengawas mengakhiri (ENDED).
    const now = new Date();
    const isResultReleased = attempt.exam.showResultImmediately
      ? attempt.status === 'SUBMITTED'
      : attempt.exam.status === 'ENDED' || now >= attempt.exam.scheduledEndAt;
    const reveal = attempt.status === 'SUBMITTED' && isResultReleased;

    // Sudah terkumpul tapi hasil belum dirilis: soal & jawaban disembunyikan
    // sampai waktu ujian berakhir untuk semua peserta.
    if (attempt.status === 'SUBMITTED' && !isResultReleased) {
      return {
        ...attempt,
        resultReleased: isResultReleased,
        items: [],
      };
    }

    // IN_PROGRESS/LOCKED: kirim soal ter-sanitasi (tanpa kunci/pembahasan/
    // isCorrect) + jawaban siswa sendiri supaya refresh melanjutkan isian.
    // SUBMITTED + released: detail penuh termasuk kunci & pembahasan.
    const [items, answers] = await Promise.all([
      this.prisma.examItem.findMany({
        where: { examId: attempt.examId },
        orderBy: { sortOrder: 'asc' },
        include: {
          question: {
            select: {
              id: true,
              type: true,
              stimulus: true,
              stimulusImageUrl: true,
              content: true,
              imageUrl: true,
              points: true,
              // Fase 3d anti-leak: kunci/pembahasan hanya setelah hasil dirilis
              answerKey: reveal,
              explanation: reveal,
              explanationImageUrl: reveal,
              options: {
                orderBy: { sortOrder: 'asc' },
                select: {
                  id: true,
                  content: true,
                  imageUrl: true,
                  sortOrder: true,
                  isCorrect: reveal,
                },
              },
            },
          },
        },
      }),
      this.prisma.examAnswer.findMany({
        where: { attemptId },
      }),
    ]);

    const answersMap = new Map(answers.map((a) => [a.questionId, a]));

    // Urutan soal attempt — acak tersimpan di questionOrder dipakai apa
    // adanya (pengerjaan, resume, dan hasil akhir memakai urutan yang
    // sama); attempt lama tanpa questionOrder tetap pakai sortOrder.
    const order = Array.isArray(attempt.questionOrder)
      ? (attempt.questionOrder as string[])
      : null;
    if (order?.length) {
      const pos = new Map(order.map((qid, i) => [qid, i]));
      items.sort(
        (a, b) =>
          (pos.get(a.questionId) ?? Number.MAX_SAFE_INTEGER) -
            (pos.get(b.questionId) ?? Number.MAX_SAFE_INTEGER) ||
          a.sortOrder - b.sortOrder,
      );
    }

    // Rekap per subtes (try out multi-mapel) — dihitung saat hasil dirilis.
    // Selagi mengerjakan, subtesResults berisi progres jawaban saja.
    const subtesName = new Map(attempt.exam.subtes.map((s) => [s.id, s.name]));
    const subtesAgg = new Map<string, { subtesId: string; name: string; total: number; correct: number; score: number; maxScore: number }>();
    for (const it of items) {
      if (!it.subtesId) continue;
      const agg = subtesAgg.get(it.subtesId) ?? {
        subtesId: it.subtesId,
        name: subtesName.get(it.subtesId) ?? 'Subtes',
        total: 0,
        correct: 0,
        score: 0,
        maxScore: 0,
      };
      agg.total += 1;
      agg.maxScore += it.points;
      const ans = answersMap.get(it.questionId);
      if (ans) {
        if (ans.isCorrect === true) agg.correct += 1;
        agg.score += ans.score ?? 0;
      }
      subtesAgg.set(it.subtesId, agg);
    }

    return {
      ...attempt,
      resultReleased: isResultReleased,
      subtesStates: attempt.subtesStates,
      subtesResults: reveal ? [...subtesAgg.values()] : [],
      items: items.map((item) => {
        const answer = answersMap.get(item.questionId);
        return {
          questionId: item.questionId,
          sortOrder: item.sortOrder,
          points: item.points,
          subtesId: item.subtesId,
          subtesName: item.subtesId ? (subtesName.get(item.subtesId) ?? null) : null,
          question: item.question,
          answer: answer
            ? {
                selectedOptionIds: answer.selectedOptionIds,
                textAnswer: answer.textAnswer,
                // Fase 3d anti-leak: isCorrect/score hanya setelah dirilis
                isCorrect: reveal ? answer.isCorrect : undefined,
                score: reveal ? answer.score : undefined,
              }
            : null,
        };
      }),
    };
  }

  /**
   * Autosave jawaban (debounce dari client).
   * Validasi: attempt IN_PROGRESS, question adalah bagian dari exam.
   * Fase 3d: cegah simpan jawaban jika attempt LOCKED.
   * Server-authoritative: tolak juga bila scheduled_end_at sudah lewat.
   */
  async saveAnswer(
    userId: string,
    attemptId: string,
    questionId: string,
    dto: SaveExamAnswerDto,
  ) {
    const student = await this.requireStudent(userId);
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: {
        exam: {
          select: { status: true, scheduledEndAt: true, durationMinutes: true },
        },
      },
    });
    if (!attempt || attempt.studentId !== student.id) {
      throw new NotFoundException('Attempt tidak ditemukan.');
    }
    if (attempt.status === 'LOCKED') {
      throw new BadRequestException(
        'Attempt ini dikunci karena pelanggaran proctoring. Hubungi pengawas untuk membuka.',
      );
    }
    if (attempt.status !== 'IN_PROGRESS') {
      throw new BadRequestException('Attempt ini sudah dikumpulkan.');
    }
    // Batas waktu pengerjaan total per-attempt (durationMinutes). Untuk ujian
    // bersubtes angka ini adalah jumlah durasi seluruh subtes (disinkron server)
    // sehingga istirahat antar subtes ikut memakan waktu total — tanpa guard
    // ini attempt yang ditinggal siswa menggantung sampai jadwal ujian tutup.
    if (
      attempt.exam.durationMinutes &&
      Date.now() > attempt.startedAt.getTime() + attempt.exam.durationMinutes * 60_000
    ) {
      throw new BadRequestException(
        'Waktu pengerjaan Anda sudah habis. Jawaban tidak dapat disimpan lagi.',
      );
    }
    if (attempt.exam.status === 'ENDED') {
      throw new BadRequestException(
        'Ujian sudah diakhiri pengawas. Jawaban tidak dapat disimpan lagi.',
      );
    }
    // Ujian dijeda (LOCKED) — semua interaksi pengerjaan ikut dibekukan.
    if (attempt.exam.status === 'LOCKED') {
      throw new BadRequestException(
        'Ujian sedang dijeda pengawas — lanjutkan setelah dibuka kembali.',
      );
    }
    if (new Date() > attempt.exam.scheduledEndAt) {
      throw new BadRequestException(
        'Waktu ujian sudah habis. Jawaban tidak dapat disimpan lagi.',
      );
    }

    // Validate question is part of exam — soal boleh muncul di beberapa
    // subtes (unik hanya per subtes), jadi pakai findFirst: jawaban tetap
    // dikunci per questionId dan berlaku untuk semua kemunculannya.
    const item = await this.prisma.examItem.findFirst({
      where: {
        examId: attempt.examId,
        questionId,
      },
      orderBy: { sortOrder: 'asc' },
    });
    if (!item) {
      throw new BadRequestException(
        'Soal tersebut bukan bagian dari ujian ini.',
      );
    }

    // Ujian ber-subtes: jawaban hanya diterima selama subtes aktif
    // (sudah dimulai, belum dikumpulkan, durasi belum habis).
    if (item.subtesId) {
      await this.assertSubtesWritable(attemptId, item.subtesId);
    }

    // Upsert answer (grading will be done on submit)
    return this.prisma.examAnswer.upsert({
      where: {
        attemptId_questionId: {
          attemptId,
          questionId,
        },
      },
      create: {
        attemptId,
        questionId,
        // Dedupe — opsi yang sama dikirim berulang ([A,A]) tidak boleh
        // dihitung lebih dari sekali saat penilaian.
        selectedOptionIds: [...new Set(dto.selectedOptionIds ?? [])],
        textAnswer: dto.textAnswer,
      },
      update: {
        selectedOptionIds: [...new Set(dto.selectedOptionIds ?? [])],
        textAnswer: dto.textAnswer,
      },
    });
  }

  /**
   * Tutup otomatis state subtes yang durasinya sudah lewat tapi belum
   * tersubmit (state menggantung — attempt ke-lock saat subtes habis, atau
   * client crash sebelum sempat POST submit). Mengembalikan subtesId yang
   * baru saja ditutup supaya pemanggil bisa menyegarkan data di memori.
   */
  private async closeExpiredSubtes(attemptId: string): Promise<Set<string>> {
    const now = Date.now();
    const openStates = await this.prisma.examAttemptSubtes.findMany({
      where: { attemptId, submittedAt: null },
      select: {
        id: true,
        startedAt: true,
        subtesId: true,
        subtes: { select: { durationMinutes: true } },
      },
    });
    const expired = openStates.filter(
      (st) =>
        st.subtes.durationMinutes > 0 &&
        now > st.startedAt.getTime() + st.subtes.durationMinutes * 60_000,
    );
    if (expired.length > 0) {
      await this.prisma.examAttemptSubtes.updateMany({
        where: { id: { in: expired.map((s) => s.id) } },
        data: { submittedAt: new Date(now) },
      });
    }
    return new Set(expired.map((s) => s.subtesId));
  }

  /**
   * Pastikan subtes boleh ditulis — state ada, belum dikumpulkan,
   * durasi belum habis. Durasi lewat → subtes otomatis ditandai
   * selesai dan jawaban baru ditolak.
   */
  private async assertSubtesWritable(attemptId: string, subtesId: string) {
    const st = await this.prisma.examAttemptSubtes.findUnique({
      where: { attemptId_subtesId: { attemptId, subtesId } },
      include: { subtes: { select: { name: true, durationMinutes: true } } },
    });
    if (!st) {
      throw new BadRequestException('Subtes belum dimulai — tekan "Mulai Subtes" dulu.');
    }
    if (st.submittedAt) {
      throw new BadRequestException('Subtes ini sudah dikumpulkan.');
    }
    if (
      st.subtes.durationMinutes > 0 &&
      Date.now() > st.startedAt.getTime() + st.subtes.durationMinutes * 60_000
    ) {
      await this.prisma.examAttemptSubtes.update({
        where: { id: st.id },
        data: { submittedAt: new Date() },
      });
      throw new BadRequestException(
        `Waktu subtes "${st.subtes.name}" sudah habis — jawaban tidak lagi disimpan.`,
      );
    }
  }

  /**
   * Mulai subtes dalam attempt — menandai timer subtes berjalan.
   * Urutan: semua subtes sebelumnya (sortOrder lebih kecil) harus sudah
   * dikumpulkan; subtes yang sama tidak bisa dimulai ulang.
   */
  async startSubtes(userId: string, attemptId: string, subtesId: string) {
    const student = await this.requireStudent(userId);
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: {
        exam: {
          select: {
            status: true,
            scheduledEndAt: true,
            durationMinutes: true,
            subtes: { orderBy: { sortOrder: 'asc' as const }, select: { id: true, name: true } },
          },
        },
      },
    });
    if (!attempt || attempt.studentId !== student.id) {
      throw new NotFoundException('Attempt tidak ditemukan.');
    }
    if (attempt.status !== 'IN_PROGRESS') {
      throw new BadRequestException('Attempt ini sudah dikumpulkan.');
    }
    if (attempt.exam.status === 'LOCKED') {
      throw new BadRequestException(
        'Ujian sedang dijeda pengawas — lanjutkan setelah dibuka kembali.',
      );
    }
    if (attempt.exam.status === 'ENDED' || new Date() > attempt.exam.scheduledEndAt) {
      throw new BadRequestException('Waktu ujian sudah habis.');
    }
    // Batas total per-attempt — memulai subtes baru setelah waktu duduk habis
    // hanya membuang waktu; attempt akan disapu auto-submit dalam hitungan detik.
    if (
      attempt.exam.durationMinutes &&
      Date.now() > attempt.startedAt.getTime() + attempt.exam.durationMinutes * 60_000
    ) {
      throw new BadRequestException('Waktu pengerjaan Anda sudah habis.');
    }
    const order = attempt.exam.subtes.map((s) => s.id);
    const idx = order.indexOf(subtesId);
    if (idx === -1) throw new BadRequestException('Subtes bukan bagian ujian ini.');
    // Tutup subtes terbuka yang durasinya sudah lewat — state menggantung
    // (mis. ke-lock saat habis waktu) tidak boleh memblokir subtes berikutnya.
    await this.closeExpiredSubtes(attemptId);
    // Urutan wajib — subtes sebelumnya harus submitted.
    const prevIds = order.slice(0, idx);
    if (prevIds.length) {
      const done = await this.prisma.examAttemptSubtes.findMany({
        where: { attemptId, subtesId: { in: prevIds }, submittedAt: { not: null } },
        select: { subtesId: true },
      });
      if (done.length !== prevIds.length) {
        throw new BadRequestException('Selesaikan subtes sebelumnya dulu.');
      }
    }
    const existing = await this.prisma.examAttemptSubtes.findUnique({
      where: { attemptId_subtesId: { attemptId, subtesId } },
    });
    if (existing?.submittedAt) {
      throw new BadRequestException('Subtes ini sudah dikumpulkan.');
    }
    if (existing) return existing; // idempotent — refresh tak mereset timer
    return this.prisma.examAttemptSubtes.create({
      data: { attemptId, subtesId },
    });
  }

  /**
   * Kumpulkan subtes — mengunci jawaban subtes dan membuka subtes berikutnya.
   * Belum tentu mengakhiri attempt; submit ujian tetap terpisah.
   */
  async submitSubtes(userId: string, attemptId: string, subtesId: string) {
    const student = await this.requireStudent(userId);
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      select: {
        studentId: true,
        status: true,
        examId: true,
        exam: { select: { status: true } },
      },
    });
    if (!attempt || attempt.studentId !== student.id) {
      throw new NotFoundException('Attempt tidak ditemukan.');
    }
    if (attempt.status !== 'IN_PROGRESS') {
      throw new BadRequestException('Attempt ini sudah dikumpulkan.');
    }
    if (attempt.exam.status === 'LOCKED') {
      throw new BadRequestException(
        'Ujian sedang dijeda pengawas — lanjutkan setelah dibuka kembali.',
      );
    }
    const st = await this.prisma.examAttemptSubtes.findUnique({
      where: { attemptId_subtesId: { attemptId, subtesId } },
    });
    if (!st) throw new BadRequestException('Subtes belum dimulai.');
    if (st.submittedAt) return st; // idempotent
    const updated = await this.prisma.examAttemptSubtes.update({
      where: { id: st.id },
      data: { submittedAt: new Date() },
    });
    // Semua subtes selesai = ujian selesai — finalisasi otomatis. Tanpa ini
    // siswa yang menutup aplikasi setelah subtes terakhir (wajar — setiap
    // subtes "terkunci permanen" terasa seperti selesai) tidak pernah mendapat
    // nilai akhir: attempt menggantung IN_PROGRESS sampai batas durasi total
    // berjam-jam kemudian, dan mode showResultImmediately tidak menampilkan
    // apa pun selama itu.
    // State subtes baru dibuat saat subtes DIMULAI — subtes yang belum disentuh
    // tidak punya baris sama sekali. Karena itu bandingkan jumlah subtes ujian
    // dengan jumlah state yang sudah submitted, bukan sisa baris terbuka.
    const [totalSubtes, submittedSubtes] = await Promise.all([
      this.prisma.examSubtes.count({ where: { examId: attempt.examId } }),
      this.prisma.examAttemptSubtes.count({
        where: { attemptId, submittedAt: { not: null } },
      }),
    ]);
    if (totalSubtes > 0 && submittedSubtes >= totalSubtes) {
      // Hanya bila seluruh soal memang terbagi dalam subtes — soal di luar
      // subtes (jarang) masih bisa dikerjakan siswa sebelum submit manual.
      const strayItems = await this.prisma.examItem.count({
        where: { examId: attempt.examId, subtesId: null },
      });
      if (strayItems === 0) {
        try {
          await this.submit(userId, attemptId, {} as SubmitExamDto);
        } catch {
          // Finalisasi batal (ujian ke-lock/ended bersamaan, dsb) — sweep
          // auto-submit tetap menjadi backstop; subtes sudah tercatat selesai.
        }
      }
    }
    return updated;
  }

  /**
   * Manual submit oleh siswa.
   * Validasi: attempt IN_PROGRESS milik siswa, tolak bila LOCKED.
   * Submit terlambat tetap diterima (dicatat lateByMs) — hasil tetap
   * terkunci sampai scheduled_end_at (result release, Fase 3e).
   * Race-safe vs auto-submit via updateMany bersyarat.
   */
  async submit(userId: string, attemptId: string, _dto: SubmitExamDto) {
    const student = await this.requireStudent(userId);
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: {
        exam: {
          select: {
            status: true,
            scheduledEndAt: true,
            subtes: { select: { id: true } },
          },
        },
      },
    });
    if (!attempt || attempt.studentId !== student.id) {
      throw new NotFoundException('Attempt tidak ditemukan.');
    }
    if (attempt.status === 'LOCKED') {
      throw new BadRequestException(
        'Attempt ini dikunci karena pelanggaran proctoring. Hubungi pengawas untuk membuka.',
      );
    }
    if (attempt.status === 'SUBMITTED') {
      // Idempotent — klik "Kumpulkan" berulang mengembalikan detail yang
      // sama, bukan error yang membuat siswa mengira submit gagal.
      return this.getAttemptDetail(userId, attemptId);
    }
    if (attempt.status !== 'IN_PROGRESS') {
      throw new BadRequestException('Attempt ini sudah dikumpulkan.');
    }
    if (attempt.exam.status === 'ENDED') {
      throw new BadRequestException(
        'Ujian sudah diakhiri pengawas. Hubungi pengawas bila perlu klarifikasi.',
      );
    }
    if (attempt.exam.status === 'LOCKED') {
      throw new BadRequestException(
        'Ujian sedang dijeda pengawas — kumpulkan setelah dibuka kembali.',
      );
    }

    // Ujian bersubtes: subtes yang masih terbuka ikut ditutup saat
    // siswa menekan "Kumpulkan Ujian".
    if (attempt.exam.subtes.length) {
      await this.prisma.examAttemptSubtes.updateMany({
        where: { attemptId, submittedAt: null },
        data: { submittedAt: new Date() },
      });
    }

    const now = new Date();
    const lateByMs = now.getTime() - attempt.exam.scheduledEndAt.getTime();
    const lateBy = lateByMs > 0 ? Math.min(Math.floor(lateByMs), 2147483647) : null;

    // Grade the attempt
    const graded = await this.gradeAttempt(attemptId);

    // Finalisasi bersyarat (kalah race bila auto-submit menang lebih dulu)
    const finalized = await this.prisma.examAttempt.updateMany({
      where: { id: attemptId, status: 'IN_PROGRESS' },
      data: {
        status: 'SUBMITTED',
        submittedAt: now,
        score: graded.score,
        maxScore: graded.maxScore,
        lateByMs: lateBy,
      },
    });
    if (finalized.count === 0) {
      // Auto-submit scheduler menang race — attempt sudah SUBMITTED.
      // Perlakukan sebagai sukses idempotent: kembalikan detail attempt
      // supaya client pindah ke status terkumpul, bukan error 400 yang
      // membuat siswa menekan "Kumpulkan" berulang tanpa hasil.
      return this.getAttemptDetail(userId, attemptId);
    }

    // Fase 4b: catat poin berdasar score_rules aktif (idempotent, gagal poin
    // tidak boleh menggagalkan submit yang sudah final).
    await this.safeAwardExamPoints(attemptId);

    // Kembalikan detail penuh (exam + items + jawaban) — client menimpa
    // cache attempt dengan respons ini; payload tanpa relasi membuat
    // halaman attempt crash saat render (exam.proctoringEnabled dll.).
    return this.getAttemptDetail(userId, attemptId);
  }

  /**
   * Fase 4b: award poin untuk attempt yang sudah SUBMITTED.
   * Lewat antrean RabbitMQ bila aktif (submit tidak menunggu hitung poin);
   * fallback in-process. Kegagalan tidak mengubah hasil submit yang sudah
   * final — transaksi poin bisa dibuat ulang via endpoint admin.
   */
  private async safeAwardExamPoints(attemptId: string) {
    if (this.queue.enabled) {
      try {
        await this.queue.publish(POINT_AWARD_QUEUE, {
          kind: 'exam',
          attemptId,
        });
        return;
      } catch (error) {
        console.error(
          `[ExamAttempts] Publish poin ${attemptId} gagal — jalur in-process:`,
          error,
        );
      }
    }
    try {
      await this.pointTransactions.createExamTransaction(attemptId);
    } catch (error) {
      console.error(
        `[ExamAttempts] Gagal mencatat poin untuk attempt ${attemptId}:`,
        error,
      );
    }
  }

  /**
   * Grade attempt (hitung skor berdasarkan jawaban).
   * Dipanggil saat submit (manual atau auto-submit). Idempotent: aman
   * dipanggil ulang (mis. scheduler jalan 2x) karena update per-answer
   * memakai upsert-style guard (skip bila baris jawaban tidak ada).
   */
  private async gradeAttempt(attemptId: string) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: {
        exam: {
          include: {
            items: {
              include: {
                question: {
                  include: {
                    options: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!attempt) throw new NotFoundException('Attempt tidak ditemukan.');

    // maxScore dihitung dari item SAAT PENILAIAN, bukan snapshot saat attempt
    // dibuat — grading juga memakai item saat ini, jadi score & maxScore selalu
    // mereferensikan struktur soal yang sama (anti-desync bila ujian diedit
    // di tengah jendela pengerjaan).
    const maxScoreNow = attempt.exam.items.reduce(
      (sum, it) => sum + (it.points || it.question.points || 1),
      0,
    );

    const answers = await this.prisma.examAnswer.findMany({
      where: { attemptId },
    });

    const answersMap = new Map(answers.map((a) => [a.questionId, a]));
    let totalScore = 0;
    // Kumpulkan update per-jawaban lalu kirim dalam SATU transaksi —
    // sebelumnya N round-trip sequential per attempt; saat auto-submit
    // massal (ujian besar berakhir) itu membebani DB.
    const updates: Parameters<typeof this.prisma.examAnswer.update>[0][] = [];

    // Grade each question
    for (const item of attempt.exam.items) {
      const answer = answersMap.get(item.questionId);
      if (!answer) continue;

      const question = item.question;
      // Isian/essay TANPA kunci menunggu penilaian manual — isCorrect null
      // (bukan false) supaya tidak terhitung "salah" di analisis sebelum
      // tutor benar-benar menilainya.
      const manualPending =
        (question.type === 'ESSAY' || question.type === 'SHORT_ANSWER') &&
        !question.answerKey;
      let isCorrect: boolean | null = manualPending ? null : false;
      let questionScore = 0;

      // Auto-grade for choice questions — opsi jawaban selalu di-dedupe
      // (defense-in-depth; data lama mungkin masih berisi duplikat).
      const pickedIds = new Set(answer.selectedOptionIds);
      if (question.type === 'SINGLE_CHOICE' || question.type === 'TRUE_FALSE') {
        const correctOption = question.options.find((o) => o.isCorrect);
        if (
          correctOption &&
          pickedIds.size === 1 &&
          pickedIds.has(correctOption.id)
        ) {
          isCorrect = true;
          questionScore = item.points;
        }
      } else if (question.type === 'MULTIPLE_CHOICE') {
        const correctOptions = question.options
          .filter((o) => o.isCorrect)
          .map((o) => o.id);
        if (
          pickedIds.size === correctOptions.length &&
          correctOptions.every((id) => pickedIds.has(id))
        ) {
          isCorrect = true;
          questionScore = item.points;
        }
      } else if (question.type === 'TRUE_FALSE_COMPLEX') {
        // Tiap opsi = satu pernyataan; jawaban = pernyataan yang ditandai
        // Benar. SEMUA-ATAU-TIDAK SAMA SEKALI (keputusan kebijakan 19 Des 2026):
        // poin penuh hanya bila semua pernyataan cocok — proporsional+
        // pembulatan Int sebelumnya menginflasi skor (cocok 2/3 pernyataan
        // pada soal 1 poin → round(0,67)=1 poin penuh untuk jawaban salah).
        const picked = new Set(answer.selectedOptionIds);
        const total = question.options.length;
        const matched = question.options.filter(
          (o) => picked.has(o.id) === o.isCorrect,
        ).length;
        isCorrect = total > 0 && matched === total;
        questionScore = isCorrect ? item.points : 0;
      } else if (
        (question.type === 'SHORT_ANSWER' || question.type === 'ESSAY') &&
        question.answerKey
      ) {
        // Isian singkat & essay berkunci: numerik setara / teks persis /
        // typo kecil → otomatis benar. Essay tanpa kunci tetap menunggu
        // penilaian manual tutor (score 0 sementara).
        if (matchAnswerKey(answer.textAnswer ?? '', question.answerKey)) {
          isCorrect = true;
          questionScore = item.points;
        }
      }
      // Essay tanpa kunci jawaban tidak bisa auto-grade (score = 0,
      // menunggu penilaian manual).

      updates.push({
        where: { id: answer.id },
        data: { isCorrect, score: questionScore },
      });
      totalScore += questionScore;
    }

    if (updates.length) {
      await this.prisma.$transaction(
        updates.map((u) => this.prisma.examAnswer.update(u)),
      );
    }

    return { score: totalScore, maxScore: maxScoreNow };
  }

  /**
   * Akhiri ujian manual (PUBLISHED → ENDED).
   * Urutan penting: tandai ENDED dulu supaya siswa tidak bisa lagi
   * mulai/simpan jawaban, baru auto-submit semua attempt IN_PROGRESS
   * via autoSubmit (idempotent, race-safe, + poin + audit).
   * Attempt LOCKED dibiarkan — unlock manual tetap bisa, lalu worker
   * auto-submit menangkapnya (status ENDED tetap memblokir jawaban baru).
   */
  /** Batasi tutor ke ujian dalam scope mengampunya (delegasi ke ExamsService). */
  /**
   * Kolom input nilai manual — CERMINAN recapColumns di analytics: subtes bila
   * ujian bersubtes, mapel bila multi-mapel, satu kolom total selebihnya.
   * Menjaga kunci tetap sama supaya rekap analisis tinggal membaca manualScores
   * berdasarkan kunci kolomnya. (multi-kategori tanpa subtes/mapel = edge case
   * yang degradasinya hanya pada sel kolom, total tetap benar.)
   */
  private manualEntryColumns(exam: {
    items: {
      subtesId: string | null;
      points: number;
      subtes?: { id: string; name: string; sortOrder: number } | null;
      question: { subjectId?: string | null; subject?: { id: string; name: string } | null };
    }[];
  }) {
    type Col = { key: string; label: string; maxScore: number };
    const sum = new Map<string, number>();
    const add = (key: string, pts: number) => sum.set(key, (sum.get(key) ?? 0) + pts);
    if (exam.items.some((it) => it.subtesId)) {
      const meta = new Map<string, { name: string; sortOrder: number }>();
      for (const it of exam.items) {
        const key = it.subtesId ?? 'UMUM';
        if (it.subtes) meta.set(it.subtesId!, { name: it.subtes.name, sortOrder: it.subtes.sortOrder });
        add(key, it.points);
      }
      const cols: Col[] = [...meta.entries()]
        .sort((a, b) => a[1].sortOrder - b[1].sortOrder)
        .map(([key, m]) => ({ key, label: m.name, maxScore: sum.get(key) ?? 0 }));
      if (sum.has('UMUM')) cols.push({ key: 'UMUM', label: 'Umum', maxScore: sum.get('UMUM') ?? 0 });
      return cols;
    }
    const subjects = new Map<string, string>();
    for (const it of exam.items) {
      const s = it.question.subject;
      if (s) subjects.set(s.id, s.name);
    }
    if (subjects.size > 1) {
      for (const it of exam.items) add(it.question.subjectId ?? 'LAIN', it.points);
      const cols: Col[] = [...subjects.entries()].map(([key, label]) => ({
        key,
        label,
        maxScore: sum.get(key) ?? 0,
      }));
      if (sum.has('LAIN')) cols.push({ key: 'LAIN', label: 'Lainnya', maxScore: sum.get('LAIN') ?? 0 });
      return cols;
    }
    const total = exam.items.reduce((s, it) => s + it.points, 0);
    return [{ key: 'TOTAL', label: 'Nilai', maxScore: total }];
  }

  /**
   * Data grid input nilai manual untuk satu ujian kertas: daftar kolom
   * (subtes/mapel/total + skor maksimalnya) dan daftar siswa kandidat —
   * anggota gabungan kelompok target ujian — berikut nilai yang sudah
   * terinput (untuk koreksi) dan penanda attempt online (tidak boleh ditimpa).
   */
  async getManualEntry(examId: string, actor?: AuthenticatedUser) {
    await this.assertExamScope(actor, examId);
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
      include: {
        items: {
          orderBy: { sortOrder: 'asc' },
          include: {
            subtes: { select: { id: true, name: true, sortOrder: true } },
            question: {
              select: {
                subjectId: true,
                subject: { select: { id: true, name: true } },
              },
            },
          },
        },
        groups: {
          include: {
            group: {
              select: {
                id: true,
                name: true,
                members: {
                  include: {
                    student: {
                      select: { id: true, isActive: true, user: { select: { name: true } } },
                    },
                  },
                },
              },
            },
          },
        },
        // Peserta individu — jalur kode akses/try out: siswa didaftarkan
        // per-orang dan bisa berasal dari kelompok & jenjang yang berbeda.
        participants: {
          include: {
            student: {
              select: {
                id: true,
                isActive: true,
                user: { select: { name: true } },
                groupMembers: { select: { group: { select: { name: true } } } },
              },
            },
          },
        },
      },
    });
    if (!exam) throw new NotFoundException('Ujian tidak ditemukan.');
    const columns = this.manualEntryColumns(exam);

    // Siswa kandidat = anggota kelompok target (union, tanpa duplikat).
    const studentMap = new Map<string, { id: string; name: string; groupNames: string[]; isActive: boolean }>();
    for (const eg of exam.groups) {
      for (const m of eg.group.members) {
        const cur = studentMap.get(m.student.id);
        if (cur) {
          if (!cur.groupNames.includes(eg.group.name)) cur.groupNames.push(eg.group.name);
        } else {
          studentMap.set(m.student.id, {
            id: m.student.id,
            name: m.student.user.name,
            groupNames: [eg.group.name],
            isActive: m.student.isActive,
          });
        }
      }
    }

    // Peserta individu (kode akses) — union ke kandidat. groupNames diambil
    // dari keanggotaan mereka yang sebenarnya, bukan kelompok target ujian.
    for (const ep of exam.participants) {
      if (!studentMap.has(ep.student.id)) {
        studentMap.set(ep.student.id, {
          id: ep.student.id,
          name: ep.student.user.name,
          groupNames: ep.student.groupMembers.map((gm) => gm.group.name),
          isActive: ep.student.isActive,
        });
      }
    }

    const attempts = await this.prisma.examAttempt.findMany({
      where: { examId },
      include: {
        scoredBy: { select: { name: true } },
        answers: { select: { questionId: true, score: true, isCorrect: true } },
      },
    });
    const attemptByStudent = new Map(attempts.map((a) => [a.studentId, a]));

    // Kunci kolom per item — harus konsisten dengan manualEntryColumns supaya
    // rincian hasil online terbaca di sel yang sama dengan input manual.
    const hasSubtesItems = exam.items.some((it) => it.subtesId);
    const subjectCount = new Set(
      exam.items.map((it) => it.question.subject?.id).filter(Boolean),
    ).size;
    const keyOf = (item: (typeof exam.items)[number]): string => {
      if (hasSubtesItems) return item.subtesId ?? 'UMUM';
      if (subjectCount > 1) return item.question.subjectId ?? 'LAIN';
      return 'TOTAL';
    };
    // Siswa yang sudah punya attempt manual tapi tidak lagi di kelompok target
    // tetap ditampilkan supaya nilainya bisa dikoreksi/dihapus.
    const orphanIds = attempts.filter((a) => !studentMap.has(a.studentId)).map((a) => a.studentId);
    if (orphanIds.length) {
      const orphans = await this.prisma.student.findMany({
        where: { id: { in: orphanIds } },
        select: {
          id: true,
          isActive: true,
          user: { select: { name: true } },
          groupMembers: { select: { group: { select: { name: true } } } },
        },
      });
      for (const st of orphans) {
        studentMap.set(st.id, {
          id: st.id,
          name: st.user.name,
          groupNames: st.groupMembers.map((gm) => gm.group.name),
          isActive: st.isActive,
        });
      }
    }

    const students = [...studentMap.values()]
      .sort((a, b) => a.name.localeCompare(b.name, 'id'))
      .map((s) => {
        const a = attemptByStudent.get(s.id);
        // Rincian hasil attempt ONLINE per kolom — supaya penginput bisa
        // melihat benar berapa / skor per subtes-mapel tanpa membuka analisis.
        let onlineResult: {
          attemptId: string;
          status: string;
          scores: Record<string, { correct: number; total: number; score: number }>;
          totalCorrect: number;
          totalQuestions: number;
          totalScore: number;
          maxScore: number;
          submittedAt: Date | null;
        } | null = null;
        if (a && !a.manualEntry) {
          const ansByQ = new Map(a.answers.map((x) => [x.questionId, x]));
          const perCol: Record<string, { correct: number; total: number; score: number }> = {};
          for (const item of exam.items) {
            const key = keyOf(item);
            if (!perCol[key]) perCol[key] = { correct: 0, total: 0, score: 0 };
            perCol[key].total += 1;
            const ans = ansByQ.get(item.questionId);
            if (ans) {
              perCol[key].score += ans.score;
              if (ans.isCorrect === true) perCol[key].correct += 1;
            }
          }
          onlineResult = {
            attemptId: a.id,
            status: a.status,
            scores: perCol,
            totalCorrect: a.answers.filter((x) => x.isCorrect === true).length,
            totalQuestions: exam.items.length,
            totalScore: a.score,
            maxScore: a.maxScore,
            submittedAt: a.submittedAt,
          };
        }
        return {
          ...s,
          onlineAttempt: a ? !a.manualEntry : false,
          onlineResult,
          entry: a?.manualEntry
            ? {
                attemptId: a.id,
                scores: (a.manualScores as Record<string, number> | null) ?? {},
                total: a.score,
                note: a.scoreNote,
                scoredByName: a.scoredBy?.name ?? null,
                scoredAt: a.scoredAt,
              }
            : null,
        };
      });

    return {
      exam: {
        id: exam.id,
        title: exam.title,
        paperBased: exam.paperBased,
        maxScore: exam.maxScore,
        status: exam.status,
        groupCount: exam.groups.length,
        participantCount: exam.participants.length,
      },
      columns,
      students,
    };
  }

  /**
   * Simpan nilai manual batch — upsert satu attempt manual per siswa.
   * Attempt online yang sudah ada TIDAK boleh ditimpa (dilewati + dilaporkan).
   * Skor divalidasi terhadap maksimum kolomnya; nilai tidak valid ditolak
   * dengan pesan yang menyebut siswanya.
   */
  /**
   * Pencarian siswa aktif untuk fitur "tambah siswa" di grid input nilai —
   * dipakai saat peserta ujian (mis. TO/UTBK via kode akses) lintas kelompok
   * & jenjang. Ter-scope ujian seperti grid; mengembalikan info minimal.
   */
  async searchManualEntryCandidates(examId: string, search: string, actor?: AuthenticatedUser) {
    await this.assertExamScope(actor, examId);
    const term = (search ?? '').trim();
    if (term.length < 2) return [];
    const rows = await this.prisma.student.findMany({
      where: {
        isActive: true,
        NOT: { user: { email: { endsWith: '@deleted.local' } } },
        user: { name: { contains: term, mode: 'insensitive' } },
      },
      select: {
        id: true,
        user: { select: { name: true } },
        groupMembers: { select: { group: { select: { name: true } } }, take: 3 },
      },
      take: 10,
    });
    return rows.map((st) => ({
      id: st.id,
      name: st.user.name,
      groupNames: st.groupMembers.map((gm) => gm.group.name),
    }));
  }

  async saveManualScores(examId: string, dto: SaveManualScoresDto, actor?: AuthenticatedUser) {
    await this.assertExamScope(actor, examId);
    const grid = await this.getManualEntry(examId, actor);
    const colMap = new Map(grid.columns.map((col) => [col.key, col]));
    const studentMap = new Map<
      string,
      { id: string; name: string; groupNames: string[]; isActive: boolean; onlineAttempt: boolean }
    >(grid.students.map((s) => [s.id, s]));
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
      select: { scheduledStartAt: true, maxScore: true },
    });
    if (!exam) throw new NotFoundException('Ujian tidak ditemukan.');
    const now = new Date();

    // Siswa di luar daftar kandidat (bukan anggota/peserta) tetap bisa
    // dinilai bila siswa aktif yang valid — alur "tambah siswa dari kelompok
    // lain" untuk TO/UTBK yang pesertanya lintas kelompok & jenjang.
    const extraIds = dto.entries
      .map((e) => e.studentId)
      .filter((id) => !studentMap.has(id));
    const extraStudents = extraIds.length
      ? await this.prisma.student.findMany({
          where: { id: { in: extraIds } },
          select: { id: true, isActive: true, user: { select: { name: true } } },
        })
      : [];
    const extraMap = new Map(extraStudents.map((st) => [st.id, st]));

    const results: { studentId: string; name: string; ok: boolean; message?: string }[] = [];
    let saved = 0;
    for (const entry of dto.entries) {
      let s = studentMap.get(entry.studentId);
      if (!s) {
        const ext = extraMap.get(entry.studentId);
        if (ext && ext.isActive) {
          s = { id: ext.id, name: ext.user.name, groupNames: [], isActive: true, onlineAttempt: false };
          studentMap.set(ext.id, s);
        }
      }
      if (!s) {
        const ext = extraMap.get(entry.studentId);
        results.push({
          studentId: entry.studentId,
          name: ext?.user.name ?? '?',
          ok: false,
          message: ext ? 'Siswa tidak aktif.' : 'Siswa tidak ditemukan / bukan peserta ujian ini.',
        });
        continue;
      }
      if (s.onlineAttempt) {
        results.push({ studentId: s.id, name: s.name, ok: false, message: 'Sudah punya attempt online — reset dulu bila harus diganti manual.' });
        continue;
      }
      // Validasi tiap skor terhadap kolomnya.
      const clean: Record<string, number> = {};
      let invalid: string | null = null;
      for (const [key, raw] of Object.entries(entry.scores ?? {})) {
        const col = colMap.get(key);
        if (!col) { invalid = `kolom "${key}" tidak dikenal`; break; }
        const n = typeof raw === 'number' ? raw : Number(raw);
        if (!Number.isFinite(n) || n < 0) { invalid = `skor ${col.label} tidak valid`; break; }
        if (n > col.maxScore) { invalid = `skor ${col.label} ${n} melebihi maksimal ${col.maxScore}`; break; }
        clean[key] = Math.round(n);
      }
      if (invalid) {
        results.push({ studentId: s.id, name: s.name, ok: false, message: invalid });
        continue;
      }
      if (!Object.keys(clean).length) {
        results.push({ studentId: s.id, name: s.name, ok: false, message: 'Tidak ada nilai yang diisi.' });
        continue;
      }
      const total = Object.values(clean).reduce((sum, v) => sum + v, 0);
      const data = {
        status: 'SUBMITTED' as const,
        manualEntry: true,
        manualScores: clean,
        score: total,
        maxScore: exam.maxScore,
        submittedAt: now,
        scoredById: actor?.id ?? null,
        scoredAt: now,
        scoreNote: entry.note?.trim() || null,
      };
      const existing = await this.prisma.examAttempt.findFirst({
        where: { examId, studentId: s.id },
      });
      if (existing) {
        await this.prisma.examAttempt.update({ where: { id: existing.id }, data });
      } else {
        await this.prisma.examAttempt.create({
          data: {
            examId,
            studentId: s.id,
            startedAt: exam.scheduledStartAt,
            ...data,
          },
        });
      }
      saved += 1;
      results.push({ studentId: s.id, name: s.name, ok: true });
    }
    return {
      saved,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
  }

  private async assertExamScope(
    actor: AuthenticatedUser | undefined,
    examId: string,
  ) {
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
      select: {
        programId: true,
        levelId: true,
        subjectId: true,
        createdBy: true,
      },
    });
    if (!exam) throw new NotFoundException('Ujian tidak ditemukan.');
    await this.exams.assertExamScope(actor, { id: examId, ...exam });
  }

  async endExam(examId: string, actor?: AuthenticatedUser) {
    await this.assertExamScope(actor, examId);
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
      select: { id: true, status: true },
    });
    if (!exam) throw new NotFoundException('Ujian tidak ditemukan.');
    // LOCKED = ujian dijeda — juga bisa langsung diakhiri.
    if (exam.status !== 'PUBLISHED' && exam.status !== 'LOCKED') {
      throw new BadRequestException(
        'Hanya ujian berstatus PUBLISHED/dijeda yang bisa diakhiri.',
      );
    }

    await this.prisma.exam.update({
      where: { id: examId },
      data: { status: 'ENDED' },
    });

    // IN_PROGRESS + LOCKED ikut di-submit — jawaban apa adanya ikut dinilai.
    // Tiap attempt diisolasi try/catch: satu attempt korup tidak boleh
    // menggugurkan penutupan attempt lain (sebelumnya throw pertama menghentikan
    // loop → sisa attempt menggantung IN_PROGRESS selamanya di ujian ENDED).
    const inProgress = await this.prisma.examAttempt.findMany({
      where: { examId, status: { in: ['IN_PROGRESS', 'LOCKED'] } },
      select: { id: true },
    });
    const failed: string[] = [];
    for (const a of inProgress) {
      try {
        await this.autoSubmit(a.id);
      } catch (error) {
        failed.push(a.id);
        console.error(`[endExam] Gagal auto-submit attempt ${a.id}:`, error);
      }
    }

    const summary = await this.prisma.examAttempt.groupBy({
      by: ['status'],
      where: { examId },
      _count: { _all: true },
    });
    return {
      examId,
      status: 'ENDED' as const,
      autoSubmitted: inProgress.length - failed.length,
      failedAutoSubmit: failed.length,
      attemptSummary: summary.map((s) => ({
        status: s.status,
        count: s._count._all,
      })),
    };
  }

  /**
   * Auto-submit attempt (dipanggil oleh scheduler).
   * Tidak ada validasi userId - ini dipanggil oleh sistem.
   * Fase 3d: skip LOCKED attempts (harus di-unlock manual dulu).
   * Idempotent & race-safe: grading deterministik (aman dipanggil 2x),
   * transisi final IN_PROGRESS -> SUBMITTED dijaga via updateMany bersyarat
   * sehingga hanya 1 worker yang menang bila scheduler overlap.
   */
  async autoSubmit(attemptId: string) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: {
        exam: {
          select: {
            scheduledEndAt: true,
          },
        },
      },
    });
    // LOCKED juga di-submit — dipanggil scheduler saat waktu habis / endExam.
    if (!attempt || !['IN_PROGRESS', 'LOCKED'].includes(attempt.status)) {
      return; // Sudah SUBMITTED oleh worker lain, atau tidak ditemukan.
    }

    const now = new Date();
    const lateByMs = now.getTime() - attempt.exam.scheduledEndAt.getTime();
    const lateBy = lateByMs > 0 ? Math.min(Math.floor(lateByMs), 2147483647) : null;

    // Grade the attempt (idempotent: recompute deterministik per answer)
    const graded = await this.gradeAttempt(attemptId);

    // Finalisasi bersyarat: hanya menang bila belum SUBMITTED.
    const finalized = await this.prisma.examAttempt.updateMany({
      where: { id: attemptId, status: { in: ['IN_PROGRESS', 'LOCKED'] } },
      data: {
        status: 'SUBMITTED',
        submittedAt: now,
        score: graded.score,
        maxScore: graded.maxScore,
        lateByMs: lateBy,
      },
    });
    if (finalized.count === 0) {
      return; // Kalah race (siswa submit manual / worker lain lebih dulu).
    }

    // Fase 6: auto-submit oleh sistem tetap dicatat di audit log (actor null = SYSTEM).
    await this.audit.log({
      actorId: null,
      action: 'EXAM_ATTEMPT_AUTO_SUBMITTED',
      entity: 'ExamAttempt',
      entityId: attemptId,
      newData: { score: graded.score, lateByMs: lateBy },
    });

    // Fase 4b: catat poin untuk auto-submit juga (idempotent).
    await this.safeAwardExamPoints(attemptId);

    return this.prisma.examAttempt.findUnique({ where: { id: attemptId } });
  }

  /**
   * Get student's attempts for an exam.
   * Fase 3d: include proctoring status fields.
   * Fase 3e: result release lock - hanya kirim skor setelah scheduled_end_at terlewati.
   */
  async getStudentAttempts(userId: string, examId: string) {
    const student = await this.requireStudent(userId);
    const attempts = await this.prisma.examAttempt.findMany({
      where: { examId, studentId: student.id },
      select: {
        id: true,
        examId: true,
        studentId: true,
        status: true,
        score: true,
        maxScore: true,
        startedAt: true,
        submittedAt: true,
        lateByMs: true,
        violationCount: true,
        lockedAt: true,
        lockedBy: true,
        lockedReason: true,
        unlockedAt: true,
        unlockedBy: true,
        exam: {
          select: {
            id: true,
            title: true,
            status: true,
            scheduledEndAt: true,
            showResultImmediately: true,
          },
        },
      },
      orderBy: { startedAt: 'desc' },
    });

    // Attempt tertinggal (lupa kumpulkan / ujian lewat sebelum scheduler
    // jalan) diselesaikan di sini supaya hasilnya tetap bisa dirilis.
    const now = new Date();
    for (const a of attempts) {
      const finished =
        a.exam.status === 'ENDED' ||
        now.getTime() >= a.exam.scheduledEndAt.getTime();
      if (finished && ['IN_PROGRESS', 'LOCKED'].includes(a.status)) {
        const res = await this.autoSubmit(a.id);
        if (res) {
          a.status = 'SUBMITTED';
          a.submittedAt = res.submittedAt;
          a.score = res.score;
        }
      }
    }

    // Rilis hasil: mode langsung → skor terlihat begitu SUBMITTED;
    // mode default → tunggu jadwal berakhir / ujian diakhiri pengawas.
    return attempts.map((attempt) => {
      const released = attempt.exam.showResultImmediately
        ? attempt.status === 'SUBMITTED'
        : attempt.exam.status === 'ENDED' || now >= attempt.exam.scheduledEndAt;
      return {
        ...attempt,
        resultReleased: released,
        // Jika belum dirilis, sembunyikan skor
        score: released ? attempt.score : null,
      };
    });
  }

  /**
   * Get semua attempt yang statusnya LOCKED (lintas exam/kelompok/program).
   * Dipakai halaman proctor untuk melihat & memutuskan unlock — permission
   * `exam_proctor.unlock` bersifat global, bukan dibatasi relasi tutor-siswa.
   */
  /**
   * Siapa yang sedang mengerjakan ujian sekarang (IN_PROGRESS), lintas semua
   * ujian — untuk dialog "siswa sedang mengerjakan" di dashboard. Tutor
   * dibatasi ujian dalam scope mengampunya (program/jenjang kelompoknya atau
   * yang dia buat sendiri); peran lain melihat semua. Diurut dari yang
   * paling lama mulai — mereka yang seharusnya paling dekat selesai.
   */
  async getLiveAttempts(actor: AuthenticatedUser) {
    const scope = await this.tutorScope.for(actor);
    const rows = await this.prisma.examAttempt.findMany({
      where: {
        status: 'IN_PROGRESS',
        ...(scope
          ? {
              exam: {
                OR: [
                  { programId: { in: scope.programIds } },
                  { levelId: { in: scope.levelIds } },
                  { createdBy: actor.id },
                ],
              },
            }
          : {}),
      },
      select: {
        id: true,
        startedAt: true,
        violationCount: true,
        exam: {
          select: {
            id: true,
            title: true,
            scheduledEndAt: true,
          },
        },
        student: {
          select: {
            id: true,
            user: { select: { name: true } },
            groupMembers: {
              where: { group: { isActive: true } },
              select: { group: { select: { name: true } } },
              take: 2,
            },
          },
        },
      },
      orderBy: { startedAt: 'asc' },
      take: 100,
    });
    return rows.map((r) => ({
      attemptId: r.id,
      startedAt: r.startedAt,
      violationCount: r.violationCount,
      studentId: r.student.id,
      studentName: r.student.user.name,
      groupNames: r.student.groupMembers.map((m) => m.group.name),
      examId: r.exam.id,
      examTitle: r.exam.title,
      scheduledEndAt: r.exam.scheduledEndAt,
    }));
  }

  async getLockedAttempts() {
    return this.prisma.examAttempt.findMany({
      where: { status: 'LOCKED' },
      select: {
        id: true,
        examId: true,
        studentId: true,
        status: true,
        violationCount: true,
        lockedAt: true,
        lockedBy: true,
        lockedReason: true,
        startedAt: true,
        student: {
          select: {
            id: true,
            user: { select: { name: true, email: true } },
          },
        },
        exam: {
          select: {
            id: true,
            title: true,
            scheduledStartAt: true,
            scheduledEndAt: true,
          },
        },
      },
      orderBy: { lockedAt: 'desc' },
    });
  }

  /**
   * Get all attempts for an exam (for admin/tutor).
   * Fase 3d: include proctoring status fields.
   */
  async getExamAttempts(examId: string, actor?: AuthenticatedUser) {
    await this.assertExamScope(actor, examId);
    return this.prisma.examAttempt.findMany({
      where: { examId },
      select: {
        id: true,
        examId: true,
        studentId: true,
        status: true,
        score: true,
        maxScore: true,
        startedAt: true,
        submittedAt: true,
        lateByMs: true,
        violationCount: true,
        lockedAt: true,
        lockedBy: true,
        lockedReason: true,
        unlockedAt: true,
        unlockedBy: true,
        student: {
          select: {
            id: true,
            user: {
              select: {
                name: true,
                email: true,
              },
            },
          },
        },
        exam: {
          select: {
            id: true,
            title: true,
          },
        },
      },
      orderBy: { startedAt: 'desc' },
    });
  }

  /**
   * Reset sesi pengerjaan — hapus attempt beserta jawaban & progres subtes
   * (cascade) supaya siswa bisa mengerjakan ujian dari awal lagi.
   * Dipanggil admin/tutor dari halaman proctoring. Mengembalikan info
   * attempt yang dihapus untuk audit log.
   */
  async resetAttempt(attemptId: string, actor?: AuthenticatedUser) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: { student: { select: { user: { select: { name: true } } } } },
    });
    if (!attempt) throw new NotFoundException('Attempt tidak ditemukan.');
    await this.assertExamScope(actor, attempt.examId);
    await this.prisma.examAttempt.delete({ where: { id: attemptId } });
    return {
      success: true,
      examId: attempt.examId,
      studentName: attempt.student.user?.name ?? null,
      status: attempt.status,
    };
  }

  /**
   * Kumpulkan paksa attempt siswa oleh pengawas/admin — untuk kasus siswa
   * pulang tanpa mengumpulkan, perangkat mati, atau attempt menggantung.
   * Jawaban apa adanya ikut dinilai lewat pipeline autoSubmit yang sama
   * dengan auto-submit waktu habis (idempotent, race-safe, +poin).
   * Attempt LOCKED juga boleh — pengawas memutuskan cukup, alih-alih unlock.
   */
  async forceSubmitAttempt(attemptId: string, actor?: AuthenticatedUser) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: { student: { select: { user: { select: { name: true } } } } },
    });
    if (!attempt) throw new NotFoundException('Attempt tidak ditemukan.');
    await this.assertExamScope(actor, attempt.examId);
    if (!['IN_PROGRESS', 'LOCKED'].includes(attempt.status)) {
      throw new BadRequestException('Attempt ini sudah dikumpulkan.');
    }
    await this.autoSubmit(attemptId);
    const after = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      select: { status: true, score: true, maxScore: true, submittedAt: true },
    });
    return {
      success: after?.status === 'SUBMITTED',
      examId: attempt.examId,
      studentName: attempt.student.user?.name ?? null,
      previousStatus: attempt.status,
      score: after?.score ?? null,
      maxScore: after?.maxScore ?? null,
    };
  }

  /**
   * Review attempt untuk penilaian manual (staff/proctoring): semua soal +
   * jawaban siswa + poin tiap item — tanpa batasan anti-leak karena dipakai
   * admin/tutor yang mengoreksi esai/isian singkat.
   */
  async getAttemptReview(attemptId: string, actor?: AuthenticatedUser) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: {
        exam: {
          select: {
            id: true,
            title: true,
            items: {
              orderBy: { sortOrder: 'asc' },
              include: {
                question: {
                  include: { options: { orderBy: { sortOrder: 'asc' } } },
                },
              },
            },
          },
        },
        student: {
          select: { id: true, user: { select: { name: true, email: true } } },
        },
        answers: true,
      },
    });
    if (!attempt) throw new NotFoundException('Attempt tidak ditemukan.');
    await this.assertExamScope(actor, attempt.examId);
    const byQ = new Map(attempt.answers.map((a) => [a.questionId, a]));
    return {
      id: attempt.id,
      status: attempt.status,
      score: attempt.score,
      maxScore: attempt.maxScore,
      examTitle: attempt.exam.title,
      student: attempt.student.user,
      items: attempt.exam.items.map((it) => {
        const ans = byQ.get(it.questionId);
        return {
          questionId: it.questionId,
          sortOrder: it.sortOrder,
          points: it.points,
          question: {
            type: it.question.type,
            content: it.question.content,
            answerKey: it.question.answerKey,
            options: it.question.options.map((o) => ({
              id: o.id,
              content: o.content,
              isCorrect: o.isCorrect,
            })),
          },
          answer: ans
            ? {
                selectedOptionIds: ans.selectedOptionIds,
                textAnswer: ans.textAnswer,
                isCorrect: ans.isCorrect,
                score: ans.score,
              }
            : null,
        };
      }),
    };
  }

  /**
   * Koreksi manual skor satu jawaban (esai/isian singkat, tapi boleh juga
   * untuk tipe lain) — dibatasi 0 s.d. poin soal di ujian ini, lalu total
   * skor attempt dihitung ulang dari semua jawaban.
   */
  async gradeAnswer(
    attemptId: string,
    questionId: string,
    score: number,
    actor?: AuthenticatedUser,
  ) {
    const attempt = await this.prisma.examAttempt.findUnique({
      where: { id: attemptId },
      include: { exam: { select: { items: true } } },
    });
    if (!attempt) throw new NotFoundException('Attempt tidak ditemukan.');
    await this.assertExamScope(actor, attempt.examId);
    const item = attempt.exam.items.find((i) => i.questionId === questionId);
    if (!item) throw new NotFoundException('Soal tidak ada di ujian ini.');
    if (!Number.isFinite(score)) {
      throw new BadRequestException('Skor harus berupa angka.');
    }
    const clamped = Math.max(0, Math.min(item.points, Math.round(score)));
    await this.prisma.examAnswer.upsert({
      where: { attemptId_questionId: { attemptId, questionId } },
      create: {
        attemptId,
        questionId,
        score: clamped,
        isCorrect: clamped >= item.points ? true : clamped === 0 ? false : null,
      },
      update: {
        score: clamped,
        isCorrect: clamped >= item.points ? true : clamped === 0 ? false : null,
      },
    });
    const agg = await this.prisma.examAnswer.aggregate({
      _sum: { score: true },
      where: { attemptId },
    });
    const total = agg._sum.score ?? 0;
    await this.prisma.examAttempt.update({
      where: { id: attemptId },
      data: { score: total },
    });
    return { answerScore: clamped, score: total, maxScore: attempt.maxScore };
  }
}
