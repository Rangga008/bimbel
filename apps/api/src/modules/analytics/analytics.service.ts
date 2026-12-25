/**
 * Fase 4a — Analytics Service
 * Per-question analytics & student performance dashboard
 * Uses data from Fase 3 (exam_attempts, exam_answers) as source
 * Does NOT duplicate exam schema - pure aggregation
 */
import { Injectable, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import ExcelJS from 'exceljs';
import katex from 'katex';
import { PrismaService } from '../../common/prisma/prisma.service';
import { TutorScopeService } from '../../common/tutor-scope/tutor-scope.service';
import { PERMISSION_CODES } from '../rbac/permissions.constants';
import { barPng, barSvg } from '../../common/charts/chart-render';

/** Escape teks untuk render HTML cetak. */
function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Render satu segmen matematika `$…$`/`$$…$$` ke HTML KaTeX (cetak soal). */
function mathHtml(tex: string, display: boolean): string {
  try {
    return `<span class="math${display ? ' math-block' : ''}">` +
      katex.renderToString(tex, { throwOnError: true, displayMode: display }) +
      `</span>`;
  } catch {
    // Gagal parse — tampilkan raw apa adanya supaya soal tidak hilang.
    return esc(display ? `$$${tex}$$` : `$${tex}$`);
  }
}

/**
 * Teks biasa → HTML cetak: escape + newline jadi <br> + inline `$…$` dan
 * display `$$…$$` dirender sebagai KaTeX (sama seperti MathContent di web).
 */
function richTextInline(s: string): string {
  const re = /\$\$([^$]+?)\$\$|\$([^$\n]+?)\$/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) out += esc(s.slice(last, m.index));
    out += m[1] !== undefined ? mathHtml(m[1], true) : mathHtml(m[2], false);
    last = m.index + m[0].length;
  }
  if (last < s.length) out += esc(s.slice(last));
  return out.replace(/\n/g, '<br>');
}

/**
 * Renderer HTML whitelist untuk konten kaya (editor TipTap / import Word).
 * Tag format diteruskan sebagai tag sejenis tanpa atribut; <p>/<div>/<br>
 * menjadi pemisah baris; tag tak dikenal dibuka-bungkus (isi tetap tampil);
 * SEMUA teks di-escape — aman dari injeksi markup. KaTeX tetap dirender
 * di dalam node teks.
 */
const PRINT_TAG_MAP: Record<string, string> = {
  b: 'strong', strong: 'strong',
  i: 'em', em: 'em',
  u: 'u', ins: 'u',
  s: 's', strike: 's', del: 's',
  sub: 'sub', sup: 'sup',
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** true bila teks mengandung tag HTML (bukan sekadar entity). */
function hasHtmlTags(s: string): boolean {
  return /<\/?[a-zA-Z][^>]*>/.test(s);
}

/**
 * Konten ber-HTML → HTML cetak aman. Tokenizer sederhana: pisah tag vs teks,
 * bangun ulang hanya dari whitelist. KaTeX `$…$` diproses per node teks —
 * rumus yang melintasi tag (praktik tidak lazim) tidak dirender, sama seperti
 * MathContent di web.
 */
export function richHtmlContent(s: string): string {
  let out = '';
  // Stack tag inline terbuka — ditutup berurutan di akhir / batas blok.
  const open: string[] = [];
  const closeOpen = (upto?: string) => {
    while (open.length) {
      const top = open[open.length - 1];
      out += `</${top}>`;
      open.pop();
      if (upto && top === upto) break;
    }
  };
  let inList = 0;
  const tokenRe = /<\/?[a-zA-Z][^>]*>|[^<]+|</g;
  let m: RegExpExecArray | null;
  let pendingBreak = false;
  const flushBreak = () => {
    if (pendingBreak && out) {
      out += '<br>';
    }
    pendingBreak = false;
  };
  // Mode telan: isi <script>/<style> dibuang utuh — bukan sekadar tagnya.
  let swallowing: string | null = null;
  while ((m = tokenRe.exec(s)) !== null) {
    const tok = m[0];
    if (swallowing) {
      if (tok.startsWith('</') && tok.slice(2, -1).trim().toLowerCase().split(/\s/)[0] === swallowing)
        swallowing = null;
      continue;
    }
    if (tok.startsWith('</')) {
      const tag = tok.slice(2, -1).trim().toLowerCase().split(/\s/)[0];
      const mapped = PRINT_TAG_MAP[tag];
      if (mapped && open.includes(mapped)) closeOpen(mapped);
      else if ((tag === 'p' || tag === 'div') && !inList) {
        closeOpen();
        pendingBreak = true;
      } else if ((tag === 'ul' || tag === 'ol') && inList) {
        closeOpen();
        out += tag === 'ul' ? '</ul>' : '</ol>';
        inList--;
      } else if (tag === 'li') {
        closeOpen();
        out += '</li>';
      }
      continue;
    }
    if (tok.startsWith('<') && tok.length > 1 && tok !== '<') {
      const isClose = false;
      const inner = tok.slice(1, tok.endsWith('/>') ? -2 : -1);
      const tag = inner.trim().toLowerCase().split(/\s/)[0];
      if (tag === 'br') {
        closeOpen();
        pendingBreak = true;
      } else if (tag === 'p' || tag === 'div') {
        closeOpen();
        pendingBreak = true;
      } else if (tag === 'ul' || tag === 'ol') {
        closeOpen();
        flushBreak();
        out += tag === 'ul' ? '<ul style="margin:2px 0 2px 18px;list-style:disc">' : '<ol style="margin:2px 0 2px 18px;list-style:decimal">';
        inList++;
      } else if (tag === 'li') {
        closeOpen();
        out += '<li>';
      } else if (tag === 'script' || tag === 'style') {
        swallowing = tag;
      } else if (PRINT_TAG_MAP[tag] && !isClose) {
        flushBreak();
        const mapped = PRINT_TAG_MAP[tag];
        out += `<${mapped}>`;
        open.push(mapped);
      }
      // Tag lain (span/font/img/dll) dibuang — isinya tetap tampil sebagai teks.
      continue;
    }
    // Node teks — decode entity lalu render inline aman (escape ulang di dalam).
    flushBreak();
    out += richTextInline(decodeEntities(tok));
  }
  closeOpen();
  while (inList > 0) {
    out += '</ul>';
    inList--;
  }
  return out;
}

/**
 * Teks soal/opsi → HTML cetak: blok `[TABEL]…[/TABEL]` (hasil import Word)
 * jadi <table> asli; teks lain di-escape, newline jadi <br>, dan rumus
 * KaTeX `$…$`/`$$…$$` dirender (bukan tampil mentah).
 */
function richText(s: unknown): string {
  return String(s ?? '')
    .split(/(\[TABEL\][\s\S]*?\[\/TABEL\])/g)
    .map((part) => {
      const m = part.match(/^\[TABEL\]\s*\n([\s\S]*?)\n?\s*\[\/TABEL\]$/);
      if (!m) return hasHtmlTags(part) ? richHtmlContent(part) : richTextInline(part);
      const rows = m[1]
        .split('\n')
        .map((l) => l.split('|').map((c) => c.trim()))
        .filter((r) => r.some(Boolean));
      if (!rows.length) return '';
      const [head, ...rest] = rows;
      return (
        `<table class="dt"><thead><tr>${head.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead>` +
        `<tbody>${rest.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
      );
    })
    .join('');
}

const MONTH_ID = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];

function fmtDateId(d: Date | string | null | undefined): string {
  if (!d) return '-';
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return '-';
  return `${dt.getDate()} ${MONTH_ID[dt.getMonth()]} ${dt.getFullYear()}`;
}

/** Huruf opsi (A, B, C…) dari index urutan opsi. */
function optionLetter(i: number): string {
  return String.fromCharCode(65 + i);
}

@Injectable()
export class AnalyticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tutorScope: TutorScopeService,
  ) {}

  /**
   * Get per-question analytics for a specific question
   * Includes: attempt count, accuracy, option distribution, response time
   */
  async getQuestionAnalytics(questionId: string, examId?: string) {
    const question = await this.prisma.question.findUnique({
      where: { id: questionId },
      include: { options: { orderBy: { sortOrder: 'asc' } } },
    });

    if (!question) {
      throw new NotFoundException('Question not found');
    }

    // Jawaban HARUS discope ke ujian yang sedang dianalisis bila examId
    // diberikan — soal bank dipakai lintas ujian, dan tanpa scope ini
    // statistik "attempt/akurasi" ujian A membocorkan jawaban ujian B
    // (bug produksi: analisis tampak terisi padahal ujiannya 0 peserta).
    // Status SUBMITTED agar konsisten dengan rekap nilai — jawaban zombie
    // IN_PROGRESS tidak ikut mengembangkan angka.
    const answers = await this.prisma.examAnswer.findMany({
      where: {
        questionId,
        ...(examId ? { attempt: { examId, status: 'SUBMITTED' } } : {}),
      },
      include: {
        attempt: {
          select: {
            startedAt: true,
            submittedAt: true,
          },
        },
      },
    });

    const totalAttempts = answers.length;
    const correctAttempts = answers.filter((a) => a.isCorrect === true).length;
    const accuracy = totalAttempts > 0 ? (correctAttempts / totalAttempts) * 100 : 0;

    // Calculate option distribution
    const optionDistribution = question.options.map((option) => {
      const selectedCount = answers.filter((a) =>
        a.selectedOptionIds.includes(option.id),
      ).length;
      const selectionRate = totalAttempts > 0 ? (selectedCount / totalAttempts) * 100 : 0;

      return {
        optionId: option.id,
        optionContent: option.content,
        isCorrect: option.isCorrect,
        selectedCount,
        selectionRate,
      };
    });

    // Calculate average response time (for submitted attempts only)
    const completedAttempts = answers.filter((a) => a.attempt.submittedAt);
    let avgResponseTimeMs: number | undefined;
    if (completedAttempts.length > 0) {
      const totalTime = completedAttempts.reduce((sum, answer) => {
        const attempt = answer.attempt;
        const duration = attempt.submittedAt!.getTime() - attempt.startedAt.getTime();
        return sum + duration;
      }, 0);
      avgResponseTimeMs = totalTime / completedAttempts.length;
    }

    return {
      questionId: question.id,
      questionContent: question.content,
      questionType: question.type,
      totalAttempts,
      correctAttempts,
      accuracy: Math.round(accuracy * 100) / 100,
      optionDistribution,
      avgResponseTimeMs,
    };
  }

  /**
   * Get per-question analytics for all questions in an exam
   */

  /**
   * Batasi tutor ke ujian dalam scope mengampunya (program/level/mapel).
   * Role lain (admin/owner, scope null) tidak dibatasi.
   */
  private async assertExamScope(
    actor: { id: string; roles: string[]; permissions: string[] } | undefined,
    examId: string,
  ) {
    if (!actor) return;
    const scope = await this.tutorScope.for(actor);
    if (!scope) return;
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
      select: {
        programId: true,
        levelId: true,
        subjectId: true,
        createdBy: true,
      },
    });
    if (!exam) throw new ForbiddenException('Ujian tidak ditemukan.');
    if (exam.createdBy === actor.id) return;
    // Tutor pengampu kelompok target ujian berhak melihat analisisnya —
    // diperlukan untuk memantau hasil ujian kertas kelas bawah.
    if (scope.groupIds.length) {
      const targeted = await this.prisma.examGroup.count({
        where: { examId, groupId: { in: scope.groupIds } },
      });
      if (targeted > 0) return;
    }
    if (!exam.programId && !exam.levelId && !exam.subjectId) {
      throw new ForbiddenException(
        'Ujian global hanya bisa diakses admin akademik/owner.',
      );
    }
    this.tutorScope.assertContentRef(
      scope,
      exam.programId,
      exam.levelId,
      exam.subjectId,
    );
  }

  async getExamQuestionAnalytics(examId: string, actor?: AuthenticatedUser) {
    await this.assertExamScope(actor, examId);
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
      include: {
        items: {
          include: {
            question: {
              include: { options: { orderBy: { sortOrder: 'asc' } } },
            },
          },
          orderBy: { sortOrder: 'asc' },
        },
      },
    });

    if (!exam) {
      throw new NotFoundException('Exam not found');
    }

    const analytics = await Promise.all(
      exam.items.map(async (item) => {
        return this.getQuestionAnalytics(item.questionId, examId);
      }),
    );

    return {
      examId: exam.id,
      examTitle: exam.title,
      questionAnalytics: analytics,
    };
  }

  /**
   * Get student performance dashboard
   * Includes: score trends across exams, weak/strong topics based on tags/categories
   */
  async getStudentPerformance(studentId: string) {
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      include: { user: { select: { name: true } } },
    });

    if (!student) {
      throw new NotFoundException('Student not found');
    }

    // Get all submitted exam attempts for this student
    const attempts = await this.prisma.examAttempt.findMany({
      where: {
        studentId,
        status: 'SUBMITTED',
      },
      include: {
        exam: {
          select: {
            id: true,
            title: true,
            scheduledEndAt: true,
            category: true,
            status: true,
            showResultImmediately: true,
            subject: { select: { name: true } },
          },
        },
      },
      orderBy: { submittedAt: 'desc' },
    });

    // Build exam history
    const now = new Date();
    const examHistory = attempts.map((attempt) => {
      const percentage = attempt.maxScore > 0
        ? (attempt.score / attempt.maxScore) * 100
        : 0;

      return {
        attemptId: attempt.id,
        examId: attempt.exam.id,
        examTitle: attempt.exam.title,
        examDate: attempt.exam.scheduledEndAt,
        // Sama dengan exam-attempts.getAttempt: hasil tampil setelah
        // showResultImmediately / exam ENDED / jadwal berakhir.
        resultReleased: attempt.exam.showResultImmediately
          ? true
          : attempt.exam.status === 'ENDED' || now >= attempt.exam.scheduledEndAt,
        subjectName: attempt.exam.subject?.name ?? null,
        category: attempt.exam.category ?? null,
        score: attempt.score,
        maxScore: attempt.maxScore,
        percentage: Math.round(percentage * 100) / 100,
      };
    });

    // Get topic analysis based on question difficulty/program/level
    const topicAnalysis = await this.buildTopicAnalysis(studentId);

    // Rincian pengerjaan soal per mapel × kesulitan (ujian + latsol).
    const subjectDifficulty = await this.buildSubjectDifficulty(studentId);

    // Grafik perkembangan nilai per bab (kategori soal) antar ujian.
    const categoryProgress = await this.buildCategoryProgress(studentId);

    // Calculate overall stats
    const overallStats = this.calculateOverallStats(examHistory);

    return {
      studentId: student.id,
      studentName: student.user.name,
      examHistory,
      topicAnalysis,
      subjectDifficulty,
      categoryProgress,
      overallStats,
    };
  }

  /**
   * Rincian pengerjaan soal per mapel × tingkat kesulitan, dari jawaban ujian
   * dan latsol yang sudah disubmit: "Matematika — 200 dikerjakan, Easy 30/50
   * benar, Medium …, Hard …" — dipakai halaman Performa siswa.
   */
  private async buildSubjectDifficulty(studentId: string) {
    const select = {
      isCorrect: true,
      question: {
        select: {
          difficulty: true,
          subject: { select: { id: true, name: true } },
        },
      },
    } as const;
    const [examAnswers, latsolAnswers] = await Promise.all([
      this.prisma.examAnswer.findMany({
        where: { attempt: { studentId, status: 'SUBMITTED' } },
        select,
      }),
      this.prisma.latsolAnswer.findMany({
        where: { attempt: { studentId, status: 'SUBMITTED' } },
        select,
      }),
    ]);

    type Bucket = { total: number; correct: number };
    const blank = (): Bucket => ({ total: 0, correct: 0 });
    const groups = new Map<
      string,
      {
        subjectId: string | null;
        subjectName: string;
        total: number;
        correct: number;
        easy: Bucket;
        medium: Bucket;
        hard: Bucket;
      }
    >();

    for (const a of [...examAnswers, ...latsolAnswers]) {
      const sid = a.question.subject?.id ?? null;
      const key = sid ?? '_umum';
      if (!groups.has(key)) {
        groups.set(key, {
          subjectId: sid,
          subjectName: a.question.subject?.name ?? 'Umum',
          total: 0,
          correct: 0,
          easy: blank(),
          medium: blank(),
          hard: blank(),
        });
      }
      const g = groups.get(key)!;
      const diff = (a.question.difficulty ?? '').toUpperCase();
      const bucket =
        diff === 'EASY' ? g.easy : diff === 'HARD' ? g.hard : g.medium;
      g.total++;
      bucket.total++;
      if (a.isCorrect === true) {
        g.correct++;
        bucket.correct++;
      }
    }

    return Array.from(groups.values())
      .map((g) => ({
        ...g,
        accuracy: g.total ? Math.round((g.correct / g.total) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.total - a.total || a.subjectName.localeCompare(b.subjectName));
  }

  /**
   * Perkembangan nilai per bab (question.category) dari ujian ke ujian.
   * Output: { categories: string[], points: [{attemptId, examTitle, date,
   *   perCategory: {<cat>: {correct,total,percent}} }] } — tiap titik satu
   * attempt SUBMITTED, diurut kronologis untuk sumbu-X chart.
   */
  private async buildCategoryProgress(studentId: string) {
    const attempts = await this.prisma.examAttempt.findMany({
      where: { studentId, status: 'SUBMITTED' },
      orderBy: { submittedAt: 'asc' },
      take: 40,
      select: {
        id: true,
        submittedAt: true,
        exam: {
          select: {
            title: true,
            items: {
              select: {
                points: true,
                question: { select: { id: true, category: true } },
              },
            },
          },
        },
        answers: {
          select: {
            questionId: true,
            score: true,
            isCorrect: true,
          },
        },
      },
    });

    // Nama kategori diresolve dari definisi tipe konten (Bab 1, dsb.).
    const catDefs = await this.prisma.contentCategoryDef.findMany({
      select: { code: true, name: true },
    });
    const catName = new Map(catDefs.map((c) => [c.code, c.name]));

    const categories: string[] = [];
    const seen = new Set<string>();
    const points = attempts.map((attempt) => {
      const perCategory: Record<
        string,
        { correct: number; total: number; score: number; maxScore: number; percent: number }
      > = {};
      const answerByQ = new Map(attempt.answers.map((a) => [a.questionId, a]));

      for (const item of attempt.exam.items) {
        const code = item.question.category || 'UMUM';
        const label = catName.get(code) ?? code;
        if (!seen.has(label)) {
          seen.add(label);
          categories.push(label);
        }
        const cell =
          perCategory[label] ??
          { correct: 0, total: 0, score: 0, maxScore: 0, percent: 0 };
        cell.total += 1;
        cell.maxScore += item.points ?? 0;
        const ans = answerByQ.get(item.question.id);
        if (ans) {
          cell.score += ans.score;
          if (ans.isCorrect === true) cell.correct += 1;
        }
        perCategory[label] = cell;
      }
      for (const c of Object.values(perCategory)) {
        c.percent = c.maxScore > 0 ? Math.round((c.score / c.maxScore) * 100) : 0;
      }
      return {
        attemptId: attempt.id,
        examTitle: attempt.exam.title,
        date: attempt.submittedAt,
        perCategory,
      };
    });

    return { categories, points };
  }

  /**
   * Build topic analysis by grouping questions by program/level/difficulty
   */
  private async buildTopicAnalysis(studentId: string) {
    // Jawaban ujian + latsol siswa — digrup per mapel supaya filter topik
    // (kuat/cukup/lemah) di halaman Performa bermakna.
    const qSel = {
      question: {
        select: {
          id: true,
          difficulty: true,
          type: true,
          subject: { select: { id: true, name: true } },
        },
      },
    } as const;
    const [examAnswers, latsolAnswers] = await Promise.all([
      this.prisma.examAnswer.findMany({
        where: { attempt: { studentId, status: 'SUBMITTED' } },
        select: { score: true, isCorrect: true, ...qSel },
      }),
      this.prisma.latsolAnswer.findMany({
        where: { attempt: { studentId, status: 'SUBMITTED' } },
        select: { score: true, isCorrect: true, ...qSel },
      }),
    ]);
    const answers = [...examAnswers, ...latsolAnswers];

    // Group per mapel — filter Lemah/Cukup/Kuat di UI bekerja pada level ini.
    const topicGroups = new Map<string, {
      totalQuestions: number;
      correctCount: number;
      totalScore: number;
      questionCount: number;
    }>();

    for (const answer of answers) {
      const question = answer.question;
      const topicName = question.subject?.name ?? 'Umum';

      if (!topicGroups.has(topicName)) {
        topicGroups.set(topicName, {
          totalQuestions: 0,
          correctCount: 0,
          totalScore: 0,
          questionCount: 0,
        });
      }

      const group = topicGroups.get(topicName)!;
      group.totalQuestions++;
      group.questionCount++;
      group.totalScore += answer.score;

      if (answer.isCorrect === true) {
        group.correctCount++;
      }
    }

    // Convert to topic analysis array
    const topicAnalysis = Array.from(topicGroups.entries()).map(([topicName, data]) => {
      const accuracy = data.totalQuestions > 0
        ? (data.correctCount / data.totalQuestions) * 100
        : 0;
      const avgScore = data.questionCount > 0
        ? data.totalScore / data.questionCount
        : 0;

      let weaknessLevel: 'STRONG' | 'AVERAGE' | 'WEAK';
      if (accuracy >= 80) weaknessLevel = 'STRONG';
      else if (accuracy >= 50) weaknessLevel = 'AVERAGE';
      else weaknessLevel = 'WEAK';

      return {
        topicName,
        totalQuestions: data.totalQuestions,
        correctCount: data.correctCount,
        accuracy: Math.round(accuracy * 100) / 100,
        avgScore: Math.round(avgScore * 100) / 100,
        weaknessLevel,
      };
    });

    return topicAnalysis;
  }

  /**
   * Calculate overall statistics from exam history
   */
  private calculateOverallStats(examHistory: any[]) {
    if (examHistory.length === 0) {
      return {
        totalExams: 0,
        totalQuestionsAttempted: 0,
        overallAccuracy: 0,
        avgScore: 0,
        avgPercentage: 0,
        bestExam: null,
        worstExam: null,
      };
    }

    const totalExams = examHistory.length;
    const totalScore = examHistory.reduce((sum, exam) => sum + exam.score, 0);
    const totalMaxScore = examHistory.reduce((sum, exam) => sum + exam.maxScore, 0);
    const avgScore = totalExams > 0 ? totalScore / totalExams : 0;
    const avgPercentage = totalMaxScore > 0 ? (totalScore / totalMaxScore) * 100 : 0;

    // Simple overall accuracy estimation (will be refined with actual question data)
    const overallAccuracy = avgPercentage;

    // Find best and worst exams
    const sortedByPercentage = [...examHistory].sort((a, b) => b.percentage - a.percentage);
    const bestExam = sortedByPercentage[0];
    const worstExam = sortedByPercentage[sortedByPercentage.length - 1];

    return {
      totalExams,
      totalQuestionsAttempted: 0, // Will be calculated when we have question count data
      overallAccuracy: Math.round(overallAccuracy * 100) / 100,
      avgScore: Math.round(avgScore * 100) / 100,
      avgPercentage: Math.round(avgPercentage * 100) / 100,
      bestExam,
      worstExam,
    };
  }

  /**
   * Get analytics for a parent's child
   */
  async getParentChildAnalytics(parentUserId: string, studentId: string) {
    const parent = await this.prisma.parent.findUnique({
      where: { userId: parentUserId },
      include: {
        parentStudents: {
          where: { studentId },
        },
      },
    });

    if (!parent || parent.parentStudents.length === 0) {
      throw new ForbiddenException('You do not have access to this student data');
    }

    return this.getStudentPerformance(studentId);
  }

  /**
   * Get analytics for a tutor's group students
   */
  async getTutorGroupAnalytics(
    actor: { id: string; roles: string[]; permissions: string[] },
    groupId: string,
  ) {
    // Staf berhak analisis akademik (admin/owner) melampaui batas ampauan
    // tutor — akun multi-peran yang membuka portal tutor tetap bisa membaca
    // analisis kelompok mana pun, konsisten dengan assertStudentPerformanceAccess.
    const staffOverride = actor.permissions.includes(
      PERMISSION_CODES.ANALYTICS_ADMIN_ACADEMIC_VIEW,
    );
    const tutor = await this.prisma.tutor.findUnique({
      where: { userId: actor.id },
      include: {
        groupTutors: {
          where: { groupId },
        },
      },
    });

    if (!staffOverride && (!tutor || tutor.groupTutors.length === 0)) {
      throw new ForbiddenException('You do not have access to this group data');
    }

    // Get all students in the group
    const groupMembers = await this.prisma.groupMember.findMany({
      where: { groupId },
      include: {
        student: {
          include: { user: { select: { name: true } } },
        },
      },
    });

    // Get performance for each student
    const studentPerformances = await Promise.all(
      groupMembers.map((member) =>
        this.getStudentPerformance(member.studentId),
      ),
    );

    return {
      groupId,
      studentCount: groupMembers.length,
      studentPerformances,
    };
  }

  /**
   * Get own performance for a student (by userId)
   */
  async getMyPerformance(userId: string) {
    const student = await this.prisma.student.findUnique({
      where: { userId },
    });

    if (!student) {
      throw new NotFoundException('Student profile not found');
    }

    return this.getStudentPerformance(student.id);
  }

  /**
   * Get analytics for admin academic (aggregated across all students)
   */
  async getAdminAcademicAnalytics(filters?: {
    programId?: string;
    levelId?: string;
    groupId?: string;
    subjectId?: string;
    category?: string;
    startDate?: Date;
    endDate?: Date;
  }) {
    // Get exam question analytics — semua ujian yang sudah berjalan/selesai.
    // ENDED wajib ikut: ujian yang selesai tetap dianalisis.
    const exams = await this.prisma.exam.findMany({
      where: {
        status: { in: ['PUBLISHED', 'LOCKED', 'ENDED'] },
        ...(filters?.programId && { items: { some: { question: { programId: filters.programId } } } }),
        ...(filters?.levelId && { items: { some: { question: { levelId: filters.levelId } } } }),
        // Filter mapel: ujian dengan field subjectId cocok ATAU memuat soal
        // mapel tsb (ujian multi-subtes menyimpan mapel di subtes/soalnya).
        ...(filters?.subjectId && {
          OR: [
            { subjectId: filters.subjectId },
            { items: { some: { question: { subjectId: filters.subjectId } } } },
            { subtes: { some: { subjectId: filters.subjectId } } },
          ],
        }),
        // Tipe ujian tersimpan di field category exam.
        ...(filters?.category && { category: filters.category }),
        ...(filters?.startDate && { scheduledEndAt: { gte: filters.startDate } }),
        ...(filters?.endDate && { scheduledEndAt: { lte: filters.endDate } }),
      },
      select: { id: true, title: true },
      take: 200,
    });

    const examAnalytics = await Promise.all(
      exams.map((exam) => this.getExamQuestionAnalytics(exam.id)),
    );

    // Get aggregate statistics — scope attempt ke ujian hasil filter agar
    // KPI konsisten dengan daftar (program/level menyaring daftar ujian).
    const allAttempts = await this.prisma.examAttempt.findMany({
      where: {
        status: 'SUBMITTED',
        examId: { in: exams.map((e) => e.id) },
        ...(filters?.groupId && {
          student: { groupMembers: { some: { groupId: filters.groupId } } },
        }),
        ...(filters?.startDate && { submittedAt: { gte: filters.startDate } }),
        ...(filters?.endDate && { submittedAt: { lte: filters.endDate } }),
      },
      select: {
        score: true,
        maxScore: true,
      },
    });

    const totalAttempts = allAttempts.length;
    const totalScore = allAttempts.reduce((sum, a) => sum + a.score, 0);
    const totalMaxScore = allAttempts.reduce((sum, a) => sum + a.maxScore, 0);
    const avgPercentage = totalMaxScore > 0 ? (totalScore / totalMaxScore) * 100 : 0;

    return {
      totalExams: exams.length,
      totalAttempts,
      avgPercentage: Math.round(avgPercentage * 100) / 100,
      examAnalytics,
    };
  }

  // ============ Rekap & Cetak Ujian (format seperti PDF hasil TO) ============

  /**
   * Data dasar rekap ujian: exam + item terurut + attempt SUBMITTED
   * beserta siswa (nama, asal sekolah, kelompok) dan jawabannya.
   */
  private async loadExamRecapBase(examId: string, groupId?: string) {
    const exam = await this.prisma.exam.findUnique({
      where: { id: examId },
      include: {
        level: { select: { name: true } },
        subject: { select: { name: true } },
        program: { select: { name: true } },
        items: {
          orderBy: { sortOrder: 'asc' },
          include: {
            subtes: { select: { id: true, name: true, sortOrder: true } },
            question: {
              include: {
                options: { orderBy: { sortOrder: 'asc' } },
                subject: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    });
    if (!exam) throw new NotFoundException('Ujian tidak ditemukan.');

    const catDefs = await this.prisma.contentCategoryDef.findMany({
      select: { code: true, name: true },
    });
    const catName = new Map(catDefs.map((c) => [c.code, c.name]));

    const rawAttempts = await this.prisma.examAttempt.findMany({
      where: {
        examId,
        status: 'SUBMITTED',
        // Filter opsional per kelompok — rekap bisa dibatasi anggota 1 kelompok.
        ...(groupId
          ? { student: { groupMembers: { some: { groupId } } } }
          : {}),
      },
      orderBy: { submittedAt: 'desc' },
      include: {
        answers: true,
        student: {
          select: {
            id: true,
            schoolOrigin: true,
            user: { select: { name: true } },
            groupMembers: {
              select: { group: { select: { name: true } } },
            },
          },
        },
      },
    });
    // Satu siswa satu baris — bila ada >1 attempt SUBMITTED (mis. attempt
    // terkunci lalu mengerjakan ulang), pakai yang terakhir dikumpulkan.
    const seen = new Set<string>();
    const attempts = rawAttempts.filter((a) => {
      if (seen.has(a.studentId)) return false;
      seen.add(a.studentId);
      return true;
    });
    attempts.sort((a, b) => b.score - a.score);

    return { exam, attempts, catName };
  }

  /**
   * Kolom rekap: mapel bila soal ujian lintas-mapel (seperti subtes TO),
   * jika tidak → bab/kategori soal, jika tidak ada → satu kolom "Total".
   */
  private recapColumns(exam: Awaited<ReturnType<typeof this.loadExamRecapBase>>['exam'], catName: Map<string, string>) {
    // Ujian multi-subtes (TO ala UTBK): kolom per SUBTES — bukan per mapel.
    // Dua subtes boleh berbagi mapel yang sama (mis. "Uji Coba" & "TKA"
    // sama-sama Matematika) dan tetap tampil sebagai kolom terpisah.
    if (exam.items.some((it) => it.subtesId)) {
      const subtesMap = new Map<string, { name: string; sortOrder: number }>();
      for (const item of exam.items) {
        if (item.subtes) subtesMap.set(item.subtes.id, item.subtes);
      }
      const ordered = [...subtesMap.entries()].sort(
        (a, b) => a[1].sortOrder - b[1].sortOrder,
      );
      const columns = ordered.map(([key, st]) => ({ key, label: st.name }));
      if (exam.items.some((it) => !it.subtesId)) {
        columns.push({ key: 'UMUM', label: 'Umum' });
      }
      return {
        kind: 'subtes' as const,
        columns,
        keyOf: (item: (typeof exam.items)[number]) => item.subtesId ?? 'UMUM',
      };
    }
    const subjects = new Map<string, string>();
    for (const item of exam.items) {
      const s = item.question.subject;
      if (s) subjects.set(s.id, s.name);
    }
    if (subjects.size > 1) {
      return {
        kind: 'subject' as const,
        columns: [...subjects.entries()].map(([key, label]) => ({ key, label })),
        keyOf: (item: (typeof exam.items)[number]) => item.question.subjectId ?? 'LAIN',
      };
    }
    const cats = new Map<string, string>();
    for (const item of exam.items) {
      const code = item.question.category || 'UMUM';
      cats.set(code, catName.get(code) ?? code);
    }
    if (cats.size > 1) {
      return {
        kind: 'category' as const,
        columns: [...cats.entries()].map(([key, label]) => ({ key, label })),
        keyOf: (item: (typeof exam.items)[number]) => item.question.category || 'UMUM',
      };
    }
    return {
      kind: 'total' as const,
      columns: [{ key: 'TOTAL', label: 'Nilai' }],
      keyOf: () => 'TOTAL',
    };
  }

  /** Rekap nilai semua siswa dalam satu ujian — ala "HASIL SIMULASI" (PDF1). */
  async getExamScoreRecap(
    examId: string,
    groupId?: string,
    actor?: AuthenticatedUser,
  ) {
    await this.assertExamScope(actor, examId);
    const { exam, attempts, catName } = await this.loadExamRecapBase(examId, groupId);
    const { columns, keyOf } = this.recapColumns(exam, catName);
    const colMax = new Map<string, number>(columns.map((c) => [c.key, 0]));
    for (const item of exam.items) {
      const key = keyOf(item);
      colMax.set(key, (colMax.get(key) ?? 0) + item.points);
    }

    const rows = attempts.map((a) => {
      const ansByQ = new Map(a.answers.map((x) => [x.questionId, x]));
      const cells = new Map<string, { correct: number; total: number; score: number; maxScore: number }>();
      for (const c of columns) cells.set(c.key, { correct: 0, total: 0, score: 0, maxScore: 0 });
      for (const item of exam.items) {
        const cell = cells.get(keyOf(item))!;
        cell.total += 1;
        cell.maxScore += item.points;
        const ans = ansByQ.get(item.questionId);
        if (ans) {
          cell.score += ans.score;
          if (ans.isCorrect === true) cell.correct += 1;
        }
      }
      // Attempt input-manual (ujian kertas): tidak ada jawaban per butir —
      // skor sel dibaca dari manualScores berdasarkan kunci kolom yang sama.
      // Kolom yang kuncinya tidak ada di input dibiarkan 0 (edge multi-
      // kategori); total baris tetap akurat karena memakai a.score.
      const manualScores = (a as { manualScores?: Record<string, number> | null }).manualScores;
      const isManual = (a as { manualEntry?: boolean }).manualEntry === true;
      if (isManual && manualScores) {
        for (const c of columns) {
          const v = manualScores[c.key];
          if (typeof v === 'number') {
            const cell = cells.get(c.key)!;
            cell.score = v;
          }
        }
      }
      const totalScore = a.score;
      const pct = a.maxScore > 0 ? Math.round((a.score / a.maxScore) * 100) : 0;
      return {
        studentId: a.student.id,
        name: a.student.user.name,
        school: a.student.schoolOrigin ?? '-',
        groups: a.student.groupMembers.map((gm) => gm.group.name),
        cells: columns.map((c) => ({ key: c.key, ...cells.get(c.key)! })),
        totalScore,
        maxScore: a.maxScore,
        totalCorrect: isManual ? null : a.answers.filter((x) => x.isCorrect === true).length,
        manualEntry: isManual,
        percentage: pct,
        submittedAt: a.submittedAt,
      };
    });

    return {
      exam: {
        id: exam.id,
        title: exam.title,
        levelName: exam.level?.name ?? null,
        subjectName: exam.subject?.name ?? null,
        programName: exam.program?.name ?? null,
        scheduledStartAt: exam.scheduledStartAt,
        maxScore: exam.maxScore,
      },
      columnKind: columns.length > 1 ? 'multi' : 'single',
      columns: columns.map((c) => ({ ...c, maxScore: colMax.get(c.key) ?? 0 })),
      rows,
      participantCount: attempts.length,
    };
  }

  /**
   * Rekap jawaban per nomor — ala "JAWABAN SISWA" (PDF2):
   * baris KUNCI + jawaban tiap siswa per nomor soal.
   */
  async getExamAnswerRecap(
    examId: string,
    groupId?: string,
    actor?: AuthenticatedUser,
  ) {
    await this.assertExamScope(actor, examId);
    const { exam, attempts: allAttempts } = await this.loadExamRecapBase(examId, groupId);
    // Attempt input-manual (ujian kertas) tidak punya jawaban per butir —
    // barisnya hanya berisi tanda strip dan mengaburkan rekap, jadi dikeluarkan.
    const attempts = allAttempts.filter(
      (a) => (a as { manualEntry?: boolean }).manualEntry !== true,
    );

    // Kunci per soal: huruf opsi benar (A,B,…) / kunci isian / label esai.
    const optionLetters = new Map<string, string>();
    const keyOfQ = new Map<string, string>();
    exam.items.forEach((item, idx) => {
      const q = item.question;
      q.options.forEach((o, i) => optionLetters.set(o.id, optionLetter(i)));
      if (q.type === 'SHORT_ANSWER') {
        keyOfQ.set(q.id, q.answerKey || '-');
      } else if (q.type === 'ESSAY') {
        keyOfQ.set(q.id, 'Esai');
      } else {
        const correct = q.options
          .map((o, i) => (o.isCorrect ? optionLetter(i) : null))
          .filter(Boolean)
          .join('');
        keyOfQ.set(q.id, correct || '-');
      }
      void idx;
    });

    const questions = exam.items.map((item, i) => ({
      no: i + 1,
      questionId: item.questionId,
      type: item.question.type,
      key: keyOfQ.get(item.questionId) ?? '-',
      points: item.points,
    }));

    const rows = attempts.map((a) => {
      const ansByQ = new Map(a.answers.map((x) => [x.questionId, x]));
      return {
        studentId: a.student.id,
        name: a.student.user.name,
        school: a.student.schoolOrigin ?? '-',
        answers: questions.map((q) => {
          const ans = ansByQ.get(q.questionId);
          if (!ans) return { display: '-', isCorrect: null };
          if (ans.selectedOptionIds.length > 0) {
            const letters = ans.selectedOptionIds
              .map((id) => optionLetters.get(id) ?? '?')
              .sort()
              .join('');
            return { display: letters, isCorrect: ans.isCorrect };
          }
          if (ans.textAnswer) {
            // TRUE_FALSE_COMPLEX: textAnswer berisi JSON internal penanda
            // pernyataan yang ditandai Salah ({"s":[uuid…]}) — bukan jawaban
            // untuk ditampilkan. Yang bermakna di sel rekap adalah huruf
            // pernyataan yang ditandai Benar (selectedOptionIds, ditangani
            // cabang di atas); kosong berarti siswa tidak menandai apa pun
            // sebagai Benar.
            if (ans.textAnswer.startsWith('{"s"')) {
              return { display: '–', isCorrect: ans.isCorrect };
            }
            return { display: ans.textAnswer, isCorrect: ans.isCorrect };
          }
          return { display: '-', isCorrect: ans.isCorrect };
        }),
      };
    });

    return {
      exam: {
        id: exam.id,
        title: exam.title,
        levelName: exam.level?.name ?? null,
        subjectName: exam.subject?.name ?? null,
      },
      questions,
      rows,
      participantCount: attempts.length,
    };
  }

  /** Lembar soal untuk dicetak (opsional sertakan kunci + pembahasan). */
  async getExamQuestionSheet(
    examId: string,
    withKey: boolean,
    actor?: AuthenticatedUser,
  ) {
    await this.assertExamScope(actor, examId);
    const { exam } = await this.loadExamRecapBase(examId);
    return {
      exam: {
        id: exam.id,
        title: exam.title,
        description: exam.description,
        levelName: exam.level?.name ?? null,
        subjectName: exam.subject?.name ?? null,
        programName: exam.program?.name ?? null,
        scheduledStartAt: exam.scheduledStartAt,
        durationMinutes: exam.durationMinutes,
      },
      questions: exam.items.map((item, i) => ({
        no: i + 1,
        type: item.question.type,
        subtesName: item.subtes?.name ?? null,
        content: item.question.content,
        imageUrl: item.question.imageUrl,
        stimulus: item.question.stimulus,
        stimulusImageUrl: item.question.stimulusImageUrl,
        points: item.points,
        options: item.question.options.map((o, oi) => ({
          letter: optionLetter(oi),
          content: o.content,
          imageUrl: o.imageUrl,
          isCorrect: o.isCorrect,
        })),
        answerKey: item.question.answerKey,
        explanation: withKey ? item.question.explanation : null,
        explanationImageUrl: withKey ? item.question.explanationImageUrl : null,
      })),
      withKey,
    };
  }

  /** Export rekap nilai ujian ke .xlsx (ExcelJS). */
  async exportExamScoreRecapXlsx(
    examId: string,
    groupId?: string,
    actor?: AuthenticatedUser,
  ) {
    await this.assertExamScope(actor, examId);
    const recap = await this.getExamScoreRecap(examId, groupId);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Rekap Nilai');

    ws.getCell('A1').value = `REKAP HASIL — ${recap.exam.title}`;
    ws.getCell('A1').font = { bold: true, size: 14 };
    ws.getCell('A2').value = [
      recap.exam.programName,
      recap.exam.levelName,
      recap.exam.subjectName,
    ]
      .filter(Boolean)
      .join(' · ');
    ws.getCell('A3').value = `Tanggal: ${fmtDateId(recap.exam.scheduledStartAt)} · Peserta: ${recap.participantCount}`;

    // Header 2 baris: nama kolom + BENAR/SKOR/NILAI per subtes; kolom akhir
    // TOTAL: BENAR + NILAI RATA-RATA (rerata NILAI tiap subtes).
    const head1 = ws.getRow(5);
    const head2 = ws.getRow(6);
    const fixed = ['No', 'Nama', 'Asal Sekolah', 'Kelompok'];
    fixed.forEach((h, i) => {
      const cell = head1.getCell(i + 1);
      cell.value = h;
      ws.mergeCells(5, i + 1, 6, i + 1);
    });
    let col = fixed.length + 1;
    for (const c of recap.columns) {
      head1.getCell(col).value = c.label;
      ws.mergeCells(5, col, 5, col + 2);
      head2.getCell(col).value = 'BENAR';
      head2.getCell(col + 1).value = 'SKOR';
      head2.getCell(col + 2).value = 'NILAI';
      col += 3;
    }
    head1.getCell(col).value = 'TOTAL';
    ws.mergeCells(5, col, 5, col + 1);
    head2.getCell(col).value = 'BENAR';
    head2.getCell(col + 1).value = 'NILAI RATA-RATA';
    head1.font = { bold: true };
    head2.font = { bold: true };

    recap.rows.forEach((r, i) => {
      const row = ws.getRow(7 + i);
      const values: (string | number)[] = [
        i + 1,
        r.name,
        r.school,
        r.groups.join('\n'),
      ];
      const nilaiPerSubtes: number[] = [];
      for (const cell of r.cells) {
        const nilai =
          cell.maxScore > 0
            ? Math.round((cell.score / cell.maxScore) * 100)
            : 0;
        nilaiPerSubtes.push(nilai);
        values.push(r.manualEntry ? "—" : cell.correct, cell.score, nilai);
      }
      const avg = nilaiPerSubtes.length
        ? Math.round(
            nilaiPerSubtes.reduce((s, v) => s + v, 0) / nilaiPerSubtes.length,
          )
        : 0;
      values.push(r.totalCorrect ?? "—", avg);
      row.values = values;
      row.getCell(4).alignment = { wrapText: true, vertical: 'top' };
    });

    ws.getColumn(1).width = 5;
    ws.getColumn(2).width = 26;
    ws.getColumn(3).width = 22;
    ws.getColumn(4).width = 20;
    for (let i = fixed.length + 1; i <= col + 1; i++) ws.getColumn(i).width = 9;

    const buffer = await wb.xlsx.writeBuffer();
    const safe = recap.exam.title.replace(/[^a-zA-Z0-9-_]+/g, '-').toLowerCase();
    return {
      buffer: Buffer.from(buffer),
      filename: `rekap-nilai-${safe}.xlsx`,
      recap,
    };
  }

  /**
   * Export rekap jawaban per nomor ke .xlsx — baris KUNCI + jawaban tiap
   * siswa per nomor, sel benar hijau / salah merah (matriks "JAWABAN SISWA").
   */
  async exportExamAnswerRecapXlsx(
    examId: string,
    groupId?: string,
    actor?: AuthenticatedUser,
  ) {
    await this.assertExamScope(actor, examId);
    const recap = await this.getExamAnswerRecap(examId, groupId);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Rekap Jawaban');

    ws.getCell('A1').value = `JAWABAN SISWA — ${recap.exam.title}`;
    ws.getCell('A1').font = { bold: true, size: 14 };
    ws.getCell('A2').value = [recap.exam.levelName, recap.exam.subjectName]
      .filter(Boolean)
      .join(' · ');
    ws.getCell('A3').value = `Peserta: ${recap.participantCount}`;

    const head = ws.getRow(5);
    head.getCell(1).value = 'NO';
    head.getCell(2).value = 'NAMA';
    head.getCell(3).value = 'ASAL SEKOLAH';
    recap.questions.forEach((q, i) => {
      const cell = head.getCell(4 + i);
      cell.value = `NO ${q.no}`;
      cell.alignment = { horizontal: 'center' };
    });
    head.font = { bold: true };

    // Baris KUNCI.
    const keyRow = ws.getRow(6);
    keyRow.getCell(2).value = 'KUNCI';
    keyRow.font = { bold: true, color: { argb: 'FF1E3A5F' } };
    recap.questions.forEach((q, i) => {
      const cell = keyRow.getCell(4 + i);
      cell.value = q.key;
      cell.alignment = { horizontal: 'center' };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F6FF' } };
    });

    const GREEN = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE7F6EC' } };
    const RED = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFFDECEC' } };
    recap.rows.forEach((r, i) => {
      const row = ws.getRow(7 + i);
      row.getCell(1).value = i + 1;
      row.getCell(2).value = r.name;
      row.getCell(3).value = r.school;
      r.answers.forEach((a, qi) => {
        const cell = row.getCell(4 + qi);
        cell.value = a.display;
        cell.alignment = { horizontal: 'center' };
        if (a.isCorrect === true) cell.fill = GREEN;
        else if (a.isCorrect === false) cell.fill = RED;
      });
    });

    ws.getColumn(1).width = 5;
    ws.getColumn(2).width = 26;
    ws.getColumn(3).width = 22;
    for (let i = 4; i <= 3 + recap.questions.length; i++) ws.getColumn(i).width = 6;
    // Freeze kolom identitas + header saat scroll — tabel puluhan nomor
    // tetap kebaca.
    ws.views = [{ state: 'frozen', xSplit: 3, ySplit: 6 }];

    const buffer = await wb.xlsx.writeBuffer();
    const safe = recap.exam.title.replace(/[^a-zA-Z0-9-_]+/g, '-').toLowerCase();
    return {
      buffer: Buffer.from(buffer),
      filename: `rekap-jawaban-${safe}.xlsx`,
      recap,
    };
  }

  /** CSS bersama untuk dokumen cetak ujian. */
  private printCss() {
    return `*{box-sizing:border-box}body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:0;padding:24px;font-size:12px}
h1{font-size:17px;margin:0 0 2px}.sub{color:#555;font-size:11px;margin-bottom:14px}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #999;padding:4px 6px;text-align:left;vertical-align:top}
th{background:#eee;font-size:11px}.num{text-align:center;width:26px}.ctr{text-align:center}
.ok{color:#0a7d2c;font-weight:bold}.bad{color:#c0392b}.key-row td{background:#f3f6ff;font-weight:bold}
.q{margin-bottom:14px;page-break-inside:avoid}.q .qh{display:flex;gap:8px}.q .qn{font-weight:bold;min-width:26px}
.opts{margin:4px 0 0 34px}.opt{margin:2px 0}.opt .ltr{font-weight:bold;display:inline-block;width:16px}
.key{background:#f3f6ff;padding:6px 8px;margin:6px 0 0 34px;font-size:11px}
img{max-width:320px;max-height:200px;display:block;margin:6px 0}
.math-block{display:block;max-width:100%;overflow-x:auto;margin:4px 0}
table.dt{border-collapse:collapse;font-size:11px;margin:4px 0}
.dt th,.dt td{border:1px solid #999;padding:2px 6px;text-align:left}
.hdr{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:1px solid #999;padding-bottom:8px;margin-bottom:12px}
.lh{display:flex;justify-content:space-between;align-items:center;gap:12px;border-bottom:3px double #1e3a5f;padding-bottom:8px;margin-bottom:14px}
.lh-brand{display:flex;align-items:center;gap:10px}.lh-brand img{height:44px;width:44px;max-width:44px;object-fit:contain;margin:0}
.lh-name{font-size:16px;font-weight:800;color:#1e3a5f}.lh-tag{font-size:10px;color:#777}.lh-addr{font-size:10.5px;color:#555;margin-top:1px}
@media print{body{padding:0}.noprint{display:none}}`;
  }

  /**
   * Kop surat bersama untuk dokumen cetak: logo + nama + tagline + kontak dari
   * Pengaturan (branding/company). `base` = appUrl untuk <base href> supaya
   * path media relatif (/api/media/…) tetap resolve saat dokumen dibuka
   * lewat blob object URL.
   */
  private async printAssets(origin?: string) {
    const [companyRow, brandingRow] = await Promise.all([
      this.prisma.appSetting.findUnique({ where: { key: 'company' } }),
      this.prisma.appSetting.findUnique({ where: { key: 'branding' } }),
    ]);
    const company = (companyRow?.value ?? {}) as Record<string, unknown>;
    const branding = (brandingRow?.value ?? {}) as Record<string, unknown>;
    // Origin request prioritas — host yang BENAR-BENAR dipakai admin saat
    // mencetak, dan /api memang diproxy same-origin di situ, jadi media
    // pasti resolve. branding.appUrl hanya cadangan bila origin tak tersedia
    // (nilainya bisa kedaluwarsa/salah isi — mis. pernah terisi tautan wa.me).
    const appUrl = (
      (origin ?? '') || ((branding.appUrl as string) || '')
    ).replace(/\/+$/, '');
    const name =
      (company.name as string) || (branding.appName as string) || 'Bimbel GFS';
    const logoUrl = (branding.logoUrl as string) || '';
    const tagline = (branding.tagline as string) || '';
    const contact = [company.address, company.phone, company.email]
      .filter((v): v is string => typeof v === 'string' && !!v)
      .join('  ·  ');
    const absLogo =
      logoUrl.startsWith('/api/') && appUrl ? `${appUrl}${logoUrl}` : logoUrl;
    const html =
      `<div class="lh"><div class="lh-brand">` +
      (absLogo
        ? `<img src="${esc(absLogo)}" alt="" onerror="this.style.display='none'">`
        : '') +
      `<div><div class="lh-name">${esc(name)}</div>` +
      (tagline ? `<div class="lh-tag">${esc(tagline)}</div>` : '') +
      (contact ? `<div class="lh-addr">${esc(contact)}</div>` : '') +
      `</div></div>` +
      `<div class="sub" style="text-align:right">Dicetak: ${new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' })}</div>` +
      `</div>`;
    return { html, base: appUrl ? `${appUrl}/` : '' };
  }

  private async printDoc(title: string, body: string, extraCss = '', origin?: string) {
    const assets = await this.printAssets(origin);
    const baseTag = assets.base ? `<base href="${esc(assets.base)}">` : '';
    // KaTeX CSS+font dari CDN — dibutuhkan untuk rumus yang dirender
    // server-side oleh richText() (dokumen dibuka di browser yang online).
    const katexCss =
      '<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css">';
    return `<!doctype html><html><head><meta charset="utf-8">${baseTag}<title>${esc(title)}</title>${katexCss}<style>${this.printCss()}</style>${extraCss ? `<style>${extraCss}</style>` : ''}</head><body>${assets.html}${body}<script>window.onload=()=>setTimeout(()=>window.print(),300)</script></body></html>`;
  }

  /** HTML cetak soal ujian. */
  async renderQuestionSheetHtml(sheet: Awaited<ReturnType<typeof this.getExamQuestionSheet>>, origin?: string) {
    const e = sheet.exam;
    const meta = [
      e.programName,
      e.levelName,
      e.subjectName,
      e.durationMinutes ? `${e.durationMinutes} menit` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    let prevSubtes: string | null | undefined;
    const qs = sheet.questions
      .map((q) => {
        // Heading seksi saat subtes berganti (soal non-subtes: q.subtesName
        // null — heading hanya muncul bila ujian memang bersubtes).
        let secHdr = '';
        if (q.subtesName !== undefined && q.subtesName !== prevSubtes) {
          prevSubtes = q.subtesName;
          if (q.subtesName) secHdr = `<div class="sechdr">${esc(q.subtesName)}</div>`;
        }
        const opts = q.options
          .map(
            (o) =>
              `<div class="opt"><span class="ltr">${o.letter}.</span> ${o.content ? richText(o.content) : ''}${o.imageUrl ? `<img class="optimg" src="${esc(o.imageUrl)}">` : ''}${sheet.withKey && o.isCorrect ? ' <b class="ok">✓</b>' : ''}</div>`,
          )
          .join('');
        const stim =
          q.stimulus || q.stimulusImageUrl
            ? `<div class="stim">${q.stimulus ? richText(q.stimulus) : ''}${q.stimulusImageUrl ? `<img src="${esc(q.stimulusImageUrl)}">` : ''}</div>`
            : '';
        const key =
          sheet.withKey && (q.answerKey || q.explanation || q.explanationImageUrl)
            ? `<div class="key">${q.answerKey ? `<b>Kunci:</b> ${esc(q.answerKey)}<br>` : ''}${q.explanation ? `<b>Pembahasan:</b> ${richText(q.explanation)}` : ''}${q.explanationImageUrl ? `<img src="${esc(q.explanationImageUrl)}">` : ''}</div>`
            : '';
        return `${secHdr}<div class="q"><div class="qh"><span class="qn">${q.no}.</span><div>${stim}<div>${richText(q.content)}</div>${q.imageUrl ? `<img src="${esc(q.imageUrl)}">` : ''}<div class="opts">${opts}</div>${key}</div></div></div>`;
      })
      .join('');
    return this.printDoc(
      `Soal — ${e.title}`,
      `<div class="hdr"><div><h1>${esc(e.title)}</h1><div class="sub">${esc(meta)} · ${fmtDateId(e.scheduledStartAt)} · ${sheet.questions.length} soal${sheet.withKey ? ' · DENGAN KUNCI' : ''}</div></div></div>${qs}`,
      '.stim{background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:8px 10px;margin-bottom:8px}.optimg{display:inline-block;max-width:220px;max-height:140px;vertical-align:middle;margin:2px 0}.sechdr{font-weight:700;font-size:14px;margin:18px 0 8px;padding:6px 10px;background:#e2e8f0;border-radius:6px;text-transform:uppercase;letter-spacing:.03em;page-break-after:avoid}',
      origin,
    );
  }

  /** HTML rekap jawaban siswa per nomor (baris KUNCI + jawaban tiap siswa). */
  async renderAnswerRecapHtml(recap: Awaited<ReturnType<typeof this.getExamAnswerRecap>>, origin?: string) {
    const e = recap.exam;
    const head =
      `<tr><th class="num">NO</th><th>NAMA</th><th>ASAL SEKOLAH</th>` +
      recap.questions.map((q) => `<th class="ctr">NO ${q.no}</th>`).join('') +
      `</tr>`;
    const keyRow =
      `<tr class="key-row"><td colspan="3">KUNCI</td>` +
      recap.questions.map((q) => `<td class="ctr">${esc(q.key)}</td>`).join('') +
      `</tr>`;
    const rows = recap.rows
      .map(
        (r, i) =>
          `<tr><td class="ctr">${i + 1}</td><td>${esc(r.name)}</td><td>${esc(r.school)}</td>` +
          r.answers
            .map(
              (a) =>
                `<td class="ctr ${a.isCorrect === true ? 'ok' : a.isCorrect === false ? 'bad' : ''}">${esc(a.display)}</td>`,
            )
            .join('') +
          `</tr>`,
      )
      .join('');
    return this.printDoc(
      `Jawaban Siswa — ${e.title}`,
      `<div class="hdr"><div><h1>JAWABAN SISWA — ${esc(e.title)}</h1><div class="sub">${esc([e.levelName, e.subjectName].filter(Boolean).join(' · '))} · ${recap.participantCount} peserta</div></div></div><table>${head}${keyRow}${rows}</table>`,
      // Sel benar/salah diwarnai; kolom nomor rapat agar banyak soal tetap muat.
      `td.ok{background:#e7f6ec}td.bad{background:#fdecec}
td,th{padding:2px 4px;font-size:10px}`,
      origin,
    );
  }

  /** HTML rekap nilai semua siswa (BENAR/SKOR/NILAI per subtes + NILAI RATA-RATA — sama dengan Excel). */
  async renderScoreRecapHtml(recap: Awaited<ReturnType<typeof this.getExamScoreRecap>>, origin?: string) {
    const e = recap.exam;
    const cols = recap.columns;
    const head1 =
      `<tr><th class="num" rowspan="2">NO</th><th rowspan="2">NAMA</th><th rowspan="2">ASAL SEKOLAH</th>` +
      cols.map((c) => `<th colspan="3" class="ctr">${esc(c.label)}</th>`).join('') +
      `<th colspan="2" class="ctr">TOTAL</th></tr>`;
    const head2 =
      `<tr>` +
      cols.map(() => `<th class="ctr">BENAR</th><th class="ctr">SKOR</th><th class="ctr">NILAI</th>`).join('') +
      `<th class="ctr">BENAR</th><th class="ctr">NILAI RATA-RATA</th></tr>`;
    const rows = recap.rows
      .map((r, i) => {
        const nilai = r.cells.map((c) =>
          c.maxScore > 0 ? Math.round((c.score / c.maxScore) * 100) : 0,
        );
        const avg = nilai.length
          ? Math.round(nilai.reduce((s, v) => s + v, 0) / nilai.length)
          : 0;
        return (
          `<tr><td class="ctr">${i + 1}</td><td>${esc(r.name)}</td><td>${esc(r.school)}</td>` +
          r.cells
            .map((c, ci) => {
              // Baris input-manual tidak punya hitungan benar/total per butir.
              const benar = r.manualEntry ? '—' : `${c.correct}/${c.total}`;
              return `<td class="ctr">${benar}</td><td class="ctr">${c.score}</td><td class="ctr">${nilai[ci]}</td>`;
            })
            .join('') +
          `<td class="ctr">${r.totalCorrect ?? "—"}</td><td class="ctr"><b>${avg}</b></td></tr>`
        );
      })
      .join('');
    return this.printDoc(
      `Hasil — ${e.title}`,
      `<div class="hdr"><div><h1>HASIL ${esc(e.title)}</h1><div class="sub">${esc([e.programName, e.levelName, e.subjectName].filter(Boolean).join(' · '))} · ${fmtDateId(e.scheduledStartAt)} · ${recap.participantCount} peserta</div></div></div><table>${head1}${head2}${rows}</table>`,
      '',
      origin,
    );
  }

  /**
   * Laporan bulanan anak untuk ortu: kehadiran + ujian + latsol + poin
   * dalam satu periode YYYY-MM. Scope ortu diverifikasi via parentStudents.
   */
  async getChildMonthlyReport(parentUserId: string, studentId: string, period: string) {
    const parent = await this.prisma.parent.findUnique({
      where: { userId: parentUserId },
      include: { parentStudents: { where: { studentId } } },
    });
    if (!parent || parent.parentStudents.length === 0) {
      throw new ForbiddenException('Anda tidak memiliki akses ke data anak ini.');
    }

    const [y, m] = (period || '').split('-').map((s) => parseInt(s, 10));
    const valid = y > 2000 && m >= 1 && m <= 12;
    const ref = valid ? new Date(y, m - 1, 1) : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const gte = ref;
    const lt = new Date(ref.getFullYear(), ref.getMonth() + 1, 1);
    const periodKey = `${ref.getFullYear()}-${String(ref.getMonth() + 1).padStart(2, '0')}`;

    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      select: {
        id: true,
        schoolOrigin: true,
        user: { select: { name: true } },
        groupMembers: {
          select: {
            group: {
              select: { id: true, name: true, level: { select: { name: true } }, program: { select: { name: true } } },
            },
          },
        },
      },
    });
    if (!student) throw new NotFoundException('Siswa tidak ditemukan.');

    const [attendances, examAttempts, latsolAttempts, points] = await Promise.all([
      this.prisma.attendance.findMany({
        where: { studentId, session: { startsAt: { gte, lt } } },
        select: {
          status: true,
          session: {
            select: {
              startsAt: true,
              subject: { select: { name: true } },
              group: { select: { name: true } },
            },
          },
        },
        orderBy: { session: { startsAt: 'asc' } },
      }),
      this.prisma.examAttempt.findMany({
        where: { studentId, status: 'SUBMITTED', submittedAt: { gte, lt } },
        select: {
          score: true,
          maxScore: true,
          submittedAt: true,
          exam: { select: { title: true, subject: { select: { name: true } } } },
        },
        orderBy: { submittedAt: 'asc' },
      }),
      this.prisma.latsolAttempt.findMany({
        where: { studentId, status: 'SUBMITTED', submittedAt: { gte, lt } },
        select: {
          score: true,
          maxScore: true,
          submittedAt: true,
          package: { select: { title: true, subject: { select: { name: true } } } },
        },
        orderBy: { submittedAt: 'asc' },
      }),
      this.prisma.pointTransaction.aggregate({
        where: { studentId, period: periodKey },
        _sum: { points: true },
      }),
    ]);

    const att = { HADIR: 0, TERLAMBAT: 0, IZIN: 0, SAKIT: 0, ALFA: 0 } as Record<string, number>;
    for (const a of attendances) att[a.status] = (att[a.status] ?? 0) + 1;
    const attTotal = attendances.length;
    const attPct = attTotal ? Math.round((att.HADIR / attTotal) * 100) : 0;

    return {
      period: periodKey,
      monthLabel: `${MONTH_ID[ref.getMonth()]} ${ref.getFullYear()}`,
      student: {
        id: student.id,
        name: student.user.name,
        school: student.schoolOrigin ?? null,
        groups: student.groupMembers.map((gm) => ({
          name: gm.group.name,
          levelName: gm.group.level?.name ?? null,
          programName: gm.group.program.name,
        })),
      },
      attendance: {
        counts: att,
        total: attTotal,
        presentPercent: attPct,
        sessions: attendances.map((a) => ({
          date: a.session.startsAt,
          subjectName: a.session.subject?.name ?? null,
          groupName: a.session.group.name,
          status: a.status,
        })),
      },
      exams: examAttempts.map((a) => ({
        title: a.exam.title,
        subjectName: a.exam.subject?.name ?? null,
        score: a.score,
        maxScore: a.maxScore,
        percentage: a.maxScore > 0 ? Math.round((a.score / a.maxScore) * 100) : 0,
        date: a.submittedAt,
      })),
      latsol: latsolAttempts.map((a) => ({
        title: a.package.title,
        subjectName: a.package.subject?.name ?? null,
        score: a.score,
        maxScore: a.maxScore,
        percentage: a.maxScore > 0 ? Math.round((a.score / a.maxScore) * 100) : 0,
        date: a.submittedAt,
      })),
      pointsEarned: points._sum.points ?? 0,
    };
  }

  // =====================================================================
  // Laporan hasil belajar siswa (cetak) — matriks nilai per mapel lintas
  // beberapa ujian satu tipe (mis. Simulasi TKA 1..n), ala "Laporan Hasil
  // Belajar" bimbel: identitas + NIS + tabel nilai + grafik + tanda tangan.
  // =====================================================================

  /** Baris nilai satu ujian: persen per mapel (sesuai `columns`) + jumlah. */
  private learningReportRow(
    attempt: {
      score: number;
      maxScore: number;
      submittedAt: Date | null;
      answers: { questionId: string; score: number }[];
      exam: {
        title: string;
        scheduledStartAt: Date;
        items: {
          points: number;
          questionId: string;
          question: { subjectId: string | null };
        }[];
      };
    },
    colKey: (item: {
      question: { subjectId: string | null };
    }) => string,
    columns: { key: string }[],
  ) {
    const ansScore = new Map(attempt.answers.map((a) => [a.questionId, a.score]));
    const acc = new Map<string, { got: number; max: number }>(
      columns.map((c) => [c.key, { got: 0, max: 0 }]),
    );
    for (const item of attempt.exam.items) {
      const cell = acc.get(colKey(item));
      if (!cell) continue;
      cell.max += item.points;
      cell.got += ansScore.get(item.questionId) ?? 0;
    }
    const cells = columns.map((c) => {
      const { got, max } = acc.get(c.key)!;
      return max > 0 ? (got / max) * 100 : null; // null = ujian ini tak punya mapel tsb
    });
    const total = cells.reduce<number>((s, v) => s + (v ?? 0), 0);
    return {
      title: attempt.exam.title,
      date: attempt.exam.scheduledStartAt ?? attempt.submittedAt,
      cells,
      total,
    };
  }

  /**
   * Laporan hasil belajar siswa per tipe ujian (`category`, mis. TO/TKA).
   * `basicCategory` opsional = tipe "Tes Kemampuan Dasar" yang dirender
   * sebagai tabel tersendiri di atas tabel utama (seperti format laporan).
   */
  /** Student id untuk akun login — lempar Forbidden kalau bukan siswa. */
  async studentIdForUser(userId: string) {
    const student = await this.prisma.student.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!student) throw new ForbiddenException('Akun ini bukan siswa.');
    return student.id;
  }

  /** Pastikan ortu tertaut ke siswa — dipakai endpoint scope orang tua. */
  async assertParentOwnsChild(parentUserId: string, studentId: string) {
    const parent = await this.prisma.parent.findUnique({
      where: { userId: parentUserId },
      include: { parentStudents: { where: { studentId } } },
    });
    if (!parent || parent.parentStudents.length === 0) {
      throw new ForbiddenException('Anda tidak memiliki akses ke data anak ini.');
    }
  }

  /**
   * Akses laporan siswa: pemegang `analytics.student_performance.view`
   * bebas; tutor harus mengampu siswa tsb (anggota kelompok yang dia ajar).
   */
  async assertStudentPerformanceAccess(
    actor: { id: string; roles: string[]; permissions: string[] },
    studentId: string,
  ) {
    if (
      actor.permissions.includes(
        PERMISSION_CODES.ANALYTICS_STUDENT_PERFORMANCE_VIEW,
      )
    ) {
      return;
    }
    const scope = await this.tutorScope.for(actor);
    if (!scope) {
      // null = bukan tutor ATAU pemegang people.view (akses kurikulum penuh).
      // Yang kedua tetap staf — jangan ditolak hanya karena scope tutor-nya
      // sengaja dilepas; ini bug yang sama dengan myStudents untuk akun
      // multi-peran admin+tutor.
      if (actor.permissions.includes(PERMISSION_CODES.PEOPLE_VIEW)) return;
      throw new ForbiddenException('Tidak punya akses ke laporan siswa.');
    }
    const member = await this.prisma.groupMember.findFirst({
      where: {
        studentId,
        groupId: { in: scope.groupIds.length ? scope.groupIds : ['__none__'] },
      },
      select: { id: true },
    });
    if (!member) {
      throw new ForbiddenException(
        'Siswa ini di luar kelompok yang Anda ampu.',
      );
    }
  }

  /** Siswa yang diampu tutor — pemilih siswa di halaman laporan tutor. */
  async myStudents(
    actor: {
      id: string;
      roles: string[];
      permissions: string[];
    },
    groupId?: string,
  ) {
    // null = staff/admin tak dibatasi (bukan "tidak punya akses"!) — tutor
    // murni dapat scope objek; scope dengan groupIds kosong = tutor tanpa ampunan.
    const scope = await this.tutorScope.for(actor);
    if (scope && !scope.groupIds.length) return [];
    // Filter kelompok opsional — tetap diintersect dengan scope tutor agar
    // tutor tidak bisa mengintip siswa kelompok di luar ampunya.
    let groupIds: string[] | null = null;
    if (scope) {
      groupIds = groupId
        ? scope.groupIds.filter((g) => g === groupId)
        : scope.groupIds;
      if (!groupIds.length) return [];
    } else if (groupId) {
      groupIds = [groupId];
    }
    return this.prisma.student.findMany({
      where: {
        isActive: true,
        ...(groupIds ? { groupMembers: { some: { groupId: { in: groupIds } } } } : {}),
      },
      select: { id: true, user: { select: { name: true } } },
      orderBy: { user: { name: 'asc' } },
      take: 200,
    });
  }

  /**
   * Daftar ujian yang punya attempt SUBMITTED siswa — untuk pemilih
   * "ujian yang disertakan" di halaman Laporan Hasil Belajar.
   */
  async listReportExams(studentId: string) {
    const attempts = await this.prisma.examAttempt.findMany({
      where: { studentId, status: 'SUBMITTED' },
      select: {
        submittedAt: true,
        exam: {
          select: { id: true, title: true, category: true, scheduledStartAt: true },
        },
      },
      orderBy: { exam: { scheduledStartAt: 'asc' } },
    });
    // Label dibaca dari SEMUA definisi kategori termasuk nonaktif — ujian
    // lama masih membawa kode kategori yang sudah di-nonaktifkan dan badge-nya
    // tetap harus tampil sebagai nama, bukan kode mentah.
    const catDefs = await this.prisma.contentCategoryDef.findMany({
      select: { code: true, name: true },
    });
    const catName = new Map(catDefs.map((c) => [c.code, c.name]));
    const seen = new Map<string, { id: string; title: string; category: string | null; scheduledStartAt: Date }>();
    for (const a of attempts) {
      if (!seen.has(a.exam.id)) seen.set(a.exam.id, a.exam);
    }
    return [...seen.values()].map((e) => ({
      ...e,
      categoryLabel: e.category ? (catName.get(e.category) ?? e.category) : 'Tanpa Tipe',
    }));
  }

  /**
   * Perbandingan dua ujian pilihan pengguna — bebas tipe apa pun (TO SNBT
   * Maret vs TO SNBT Mei, pre-test vs post-test, dsb). A = pembanding awal,
   * B = pembanding akhir; delta = B - A per mapel dalam poin persen.
   * null bila siswa belum submit salah satunya.
   */
  private async buildExamComparison(
    studentId: string,
    examIdA: string,
    examIdB: string,
  ) {
    // Attempt SUBMITTED terakhir siswa untuk satu ujian (retake -> ambil
    // yang terbaru), lengkap dengan item+mapel untuk matriks persen.
    const loadLatest = async (examId: string) =>
      this.prisma.examAttempt.findFirst({
        where: { studentId, status: 'SUBMITTED', examId },
        orderBy: { submittedAt: 'desc' },
        include: {
          answers: { select: { questionId: true, score: true } },
          exam: {
            select: {
              id: true,
              title: true,
              scheduledStartAt: true,
              items: {
                orderBy: { sortOrder: 'asc' as const },
                select: {
                  points: true,
                  questionId: true,
                  question: {
                    select: {
                      subjectId: true,
                      subject: { select: { id: true, name: true } },
                    },
                  },
                },
              },
            },
          },
        },
      });
    const [pre, post] = await Promise.all([
      loadLatest(examIdA),
      loadLatest(examIdB),
    ]);
    if (!pre || !post) return null;

    // Kolom = gabungan mapel kedua ujian.
    const colMap = new Map<string, string>();
    for (const a of [pre, post]) {
      for (const item of a.exam.items) {
        const s = item.question.subject;
        const key = s?.id ?? 'UMUM';
        if (!colMap.has(key)) colMap.set(key, s?.name ?? 'Umum');
      }
    }
    const columns = [...colMap.entries()].map(([key, label]) => ({ key, label }));
    const colKey = (item: { question: { subjectId: string | null } }) =>
      item.question.subjectId ?? 'UMUM';
    const preRow = this.learningReportRow(pre, colKey, columns);
    const postRow = this.learningReportRow(post, colKey, columns);

    const rows = columns.map((c, i) => {
      const preV = preRow.cells[i];
      const postV = postRow.cells[i];
      return {
        key: c.key,
        label: c.label,
        pre: preV,
        post: postV,
        delta: preV !== null && postV !== null ? postV - preV : null,
      };
    });
    // Total = agregasi butir soal yang SAMA dengan baris mapel (got/max
    // seluruh item), BUKAN snapshot attempt.score — snapshot bisa basi
    // terhadap data jawaban (ujian diedit setelah submit, data lama) dan
    // membuat total tidak nyambung dengan baris mapel di atasnya. Dengan
    // sumber yang sama, tabel konsisten secara konstruksi: total = rata-rata
    // persen mapel terbobot poin.
    const aggPct = (a: {
      answers: { questionId: string; score: number }[];
      exam: { items: { points: number; questionId: string }[] };
    }) => {
      const ansScore = new Map(a.answers.map((x) => [x.questionId, x.score]));
      let got = 0;
      let max = 0;
      for (const item of a.exam.items) {
        max += item.points;
        got += ansScore.get(item.questionId) ?? 0;
      }
      return max > 0 ? (got / max) * 100 : null;
    };
    const preTotal = aggPct(pre);
    const postTotal = aggPct(post);
    return {
      preExam: {
        id: pre.exam.id,
        title: pre.exam.title,
        date: pre.exam.scheduledStartAt ?? pre.submittedAt,
      },
      postExam: {
        id: post.exam.id,
        title: post.exam.title,
        date: post.exam.scheduledStartAt ?? post.submittedAt,
      },
      rows,
      totals: {
        pre: preTotal,
        post: postTotal,
        delta: preTotal !== null && postTotal !== null ? postTotal - preTotal : null,
      },
    };
  }

  async getStudentLearningReport(
    studentId: string,
    category: string,
    basicCategory?: string,
    examIds?: string[],
    compare?: { a: string; b: string },
  ) {
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      select: {
        id: true,
        nis: true,
        schoolOrigin: true,
        majorChoice1: true,
        majorChoice2: true,
        user: { select: { name: true } },
        parentStudents: {
          select: { parent: { select: { user: { select: { name: true } } } } },
        },
        groupMembers: {
          where: { group: { isActive: true } },
          select: {
            group: {
              select: {
                name: true,
                level: { select: { name: true } },
                program: { select: { name: true } },
              },
            },
          },
          take: 1,
        },
      },
    });
    if (!student) throw new NotFoundException('Siswa tidak ditemukan.');

    const itemInclude = {
      items: {
        orderBy: { sortOrder: 'asc' as const },
        select: {
          points: true,
          questionId: true,
          question: {
            select: { subjectId: true, subject: { select: { id: true, name: true } } },
          },
        },
      },
    };
    const loadAttempts = (cat: string, ids?: string[]) =>
      this.prisma.examAttempt.findMany({
        where: {
          studentId,
          status: 'SUBMITTED',
          // `ids` = ujian yang dipilih user di halaman laporan — bebas lintas
          // tipe (rapor): bila ids ada, filter kategori tidak dipakai sama sekali.
          exam: ids?.length
            ? { id: { in: ids } }
            : { category: cat },
        },
        orderBy: { exam: { scheduledStartAt: 'asc' } },
        include: {
          answers: { select: { questionId: true, score: true } },
          exam: {
            select: {
              id: true,
              title: true,
              category: true,
              scheduledStartAt: true,
              program: { select: { name: true } },
              ...itemInclude,
            },
          },
        },
      });

    // Hanya attempt SUBMITTED terakhir per ujian (kalau siswa retake).
    const latestPerExam = (
      attempts: Awaited<ReturnType<typeof loadAttempts>>,
    ) => {
      const byExam = new Map<string, (typeof attempts)[number]>();
      for (const a of attempts) byExam.set(a.exam.id, a);
      return [...byExam.values()].sort(
        (x, y) =>
          new Date(x.exam.scheduledStartAt).getTime() -
          new Date(y.exam.scheduledStartAt).getTime(),
      );
    };

    const catDefs = await this.prisma.contentCategoryDef.findMany({
      select: { code: true, name: true },
    });
    const catLabel = (code: string) =>
      catDefs.find((c) => c.code === code)?.name ?? code;

    const buildSection = async (cat: string, ids?: string[]) => {
      if (!cat && !ids?.length) return null;
      const attempts = latestPerExam(await loadAttempts(cat, ids));
      // Kolom = gabungan mapel dari semua ujian pada tipe ini.
      const colMap = new Map<string, string>();
      for (const a of attempts) {
        for (const item of a.exam.items) {
          const s = item.question.subject;
          const key = s?.id ?? 'UMUM';
          if (!colMap.has(key)) colMap.set(key, s?.name ?? 'Umum');
        }
      }
      const columns = [...colMap.entries()].map(([key, label]) => ({
        key,
        label,
      }));
      const colKey = (item: {
        question: { subjectId: string | null };
      }) => item.question.subjectId ?? 'UMUM';
      const rows = attempts.map((a) => this.learningReportRow(a, colKey, columns));
      const averages = columns.map((_, i) => {
        const vals = rows.map((r) => r.cells[i]).filter((v): v is number => v !== null);
        return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
      });
      const avgTotal = rows.length
        ? rows.reduce((s, r) => s + r.total, 0) / rows.length
        : null;
      const distinctCats = [
        ...new Set(
          attempts
            .map((a) => a.exam.category)
            .filter((c): c is string => !!c),
        ),
      ];
      const label = ids?.length
        ? distinctCats.length === 1
          ? catLabel(distinctCats[0])
          : 'Ujian Terpilih'
        : catLabel(cat);
      return {
        category: cat,
        categoryLabel: label,
        columns,
        rows,
        averages,
        avgTotal,
        programName: attempts[0]?.exam.program?.name ?? null,
      };
    };

    const main = await buildSection(category, examIds);
    const basic =
      basicCategory && basicCategory !== category
        ? await buildSection(basicCategory)
        : null;
    // Perbandingan hanya bila pemanggil memilih 2 ujian eksplisit —
    // bebas lintas tipe, tidak lagi terkunci kategori pre/post test.
    const prePost =
      compare?.a && compare?.b && compare.a !== compare.b
        ? await this.buildExamComparison(studentId, compare.a, compare.b)
        : null;

    return {
      student: {
        id: student.id,
        name: student.user.name,
        nis: student.nis,
        school: student.schoolOrigin,
        majorChoice1: student.majorChoice1,
        majorChoice2: student.majorChoice2,
        parentNames: student.parentStudents.map((p) => p.parent.user.name),
        groupName: student.groupMembers[0]?.group.name ?? null,
        levelName: student.groupMembers[0]?.group.level?.name ?? null,
      },
      main,
      basic,
      prePost,
    };
  }

  /** Resolve studentId dari akun yang sedang login (untuk laporan mandiri). */
  async getMyLearningReport(
    userId: string,
    category: string,
    basicCategory?: string,
    examIds?: string[],
    compare?: { a: string; b: string },
  ) {
    const studentId = await this.studentIdForUser(userId);
    return this.getStudentLearningReport(studentId, category, basicCategory, examIds, compare);
  }

  /** Laporan anak — scope ortu diverifikasi via parentStudents. */
  async getChildLearningReport(
    parentUserId: string,
    studentId: string,
    category: string,
    basicCategory?: string,
    examIds?: string[],
    compare?: { a: string; b: string },
  ) {
    const parent = await this.prisma.parent.findUnique({
      where: { userId: parentUserId },
      include: { parentStudents: { where: { studentId } } },
    });
    if (!parent || parent.parentStudents.length === 0) {
      throw new ForbiddenException('Anda tidak memiliki akses ke data anak ini.');
    }
    return this.getStudentLearningReport(studentId, category, basicCategory, examIds, compare);
  }

  /**
   * Rekap SELURUH ujian yang pernah dikerjakan siswa — satu baris per ujian
   * (attempt SUBMITTED terakhir bila retake), lengkap nilai + persentase.
   * Dipakai halaman laporan: pilih kelompok → siswa → tabel kebawah semua ujian,
   * tanpa harus memilih tipe ujian satu per satu.
   */
  async getStudentExamRecap(studentId: string) {
    const student = await this.prisma.student.findUnique({
      where: { id: studentId },
      select: {
        id: true,
        nis: true,
        schoolOrigin: true,
        user: { select: { name: true } },
        parentStudents: {
          select: { parent: { select: { user: { select: { name: true } } } } },
        },
        groupMembers: {
          where: { group: { isActive: true } },
          select: {
            group: {
              select: {
                name: true,
                level: { select: { name: true } },
                program: { select: { name: true } },
              },
            },
          },
          take: 1,
        },
      },
    });
    if (!student) throw new NotFoundException('Siswa tidak ditemukan.');

    const catDefs = await this.prisma.contentCategoryDef.findMany({
      select: { code: true, name: true },
    });
    const catName = new Map(catDefs.map((c) => [c.code, c.name]));

    const attempts = await this.prisma.examAttempt.findMany({
      where: { studentId, status: 'SUBMITTED' },
      orderBy: { submittedAt: 'asc' },
      include: {
        exam: {
          select: {
            id: true,
            title: true,
            category: true,
            scheduledStartAt: true,
            program: { select: { name: true } },
          },
        },
      },
    });

    // Satu ujian satu baris — attempt SUBMITTED terakhir bila siswa retake.
    const byExam = new Map<string, (typeof attempts)[number]>();
    for (const a of attempts) byExam.set(a.examId, a);

    const rows = [...byExam.values()].map((a) => {
      const pct = a.maxScore > 0 ? (a.score / a.maxScore) * 100 : 0;
      return {
        examId: a.exam.id,
        title: a.exam.title,
        category: a.exam.category ?? null,
        categoryLabel: a.exam.category
          ? (catName.get(a.exam.category) ?? a.exam.category)
          : '-',
        programName: a.exam.program?.name ?? null,
        date: a.exam.scheduledStartAt,
        submittedAt: a.submittedAt,
        score: a.score,
        maxScore: a.maxScore,
        percentage: Math.round(pct * 10) / 10,
      };
    });

    const avgPercentage = rows.length
      ? Math.round((rows.reduce((s, r) => s + r.percentage, 0) / rows.length) * 10) / 10
      : null;

    return {
      student: {
        id: student.id,
        name: student.user.name,
        nis: student.nis,
        school: student.schoolOrigin,
        parentNames: student.parentStudents.map((p) => p.parent.user.name),
        groupName: student.groupMembers[0]?.group.name ?? null,
        levelName: student.groupMembers[0]?.group.level?.name ?? null,
        programName: student.groupMembers[0]?.group.program?.name ?? null,
      },
      rows,
      examCount: rows.length,
      avgPercentage,
    };
  }

  /** Rekap seluruh ujian mandiri — siswa (data sendiri). */
  async getMyExamRecap(userId: string) {
    return this.getStudentExamRecap(await this.studentIdForUser(userId));
  }

  /** Rekap seluruh ujian anak — scope ortu diverifikasi via parentStudents. */
  async getChildExamRecap(parentUserId: string, studentId: string) {
    const parent = await this.prisma.parent.findUnique({
      where: { userId: parentUserId },
      include: { parentStudents: { where: { studentId } } },
    });
    if (!parent || parent.parentStudents.length === 0) {
      throw new ForbiddenException('Anda tidak memiliki akses ke data anak ini.');
    }
    return this.getStudentExamRecap(studentId);
  }

  /** HTML cetak rekap seluruh ujian — kop bimbel + tabel kebawah + ttd. */
  async renderExamRecapHtml(
    recap: Awaited<ReturnType<typeof this.getStudentExamRecap>>,
    origin?: string,
  ) {
    const [companyRow, brandingRow, financeRow] = await Promise.all([
      this.prisma.appSetting.findUnique({ where: { key: 'company' } }),
      this.prisma.appSetting.findUnique({ where: { key: 'branding' } }),
      this.prisma.appSetting.findUnique({ where: { key: 'finance' } }),
    ]);
    const company = (companyRow?.value ?? {}) as Record<string, unknown>;
    const branding = (brandingRow?.value ?? {}) as Record<string, unknown>;
    const finance = (financeRow?.value ?? {}) as Record<string, unknown>;
    const compName =
      (typeof company.name === 'string' && company.name) ||
      (branding.appName as string) ||
      'Bimbel GFS';
    const tagline = (branding.tagline as string) || '';
    // Origin request prioritas (sama seperti printAssets) — appUrl cadangan.
    const appUrl = (
      (origin ?? '') || ((branding.appUrl as string) || '')
    ).replace(/\/+$/, '');
    const absUrl = (u: string) =>
      u.startsWith('/api/') && appUrl ? `${appUrl}${u}` : u;
    const logoUrl = absUrl((branding.logoUrl as string) || '');
    const address = (company.address as string) || '';
    const phone = (company.phone as string) || '';
    const signerName = (finance.receiptSignerName as string) || '';
    const signerTitle =
      (finance.receiptSignerTitle as string) || 'Penanggungjawab Operasional';
    const signatureUrl = absUrl((finance.receiptSignatureUrl as string) || '');

    const st = recap.student;
    const parentLabel =
      st.parentNames.join(' & ') || `Orang Tua/Wali ${st.name}`;

    const rows = recap.rows
      .map(
        (r, i) =>
          `<tr><td class="ctr">${i + 1}</td><td>${esc(r.title)}</td>` +
          `<td class="ctr">${fmtDateId(r.date)}</td>` +
          `<td class="ctr">${esc(r.categoryLabel)}</td>` +
          `<td class="ctr">${r.score}</td><td class="ctr">${r.maxScore}</td>` +
          `<td class="ctr"><b>${String(r.percentage).replace('.', ',')}</b></td></tr>`,
      )
      .join('');
    const avgRow = recap.rows.length
      ? `<tr class="avg"><td colspan="6"><b>Rata-rata persentase (${recap.examCount} ujian)</b></td>` +
        `<td class="ctr"><b>${recap.avgPercentage !== null ? String(recap.avgPercentage).replace('.', ',') : '-'}</b></td></tr>`
      : '';
    const table =
      recap.rows.length === 0
        ? '<p><i>Belum ada ujian yang selesai dikerjakan.</i></p>'
        : `<table><tr><th class="num">No</th><th>Nama Ujian</th><th class="ctr">Tanggal</th>` +
          `<th class="ctr">Tipe</th><th class="ctr">Nilai</th><th class="ctr">Skor Maks</th>` +
          `<th class="ctr">%</th></tr>${rows}${avgRow}</table>`;

    const dateStr = fmtDateId(new Date());
    const baseTag = appUrl ? `<base href="${esc(`${appUrl}/`)}">` : '';
    return `<!doctype html><html><head><meta charset="utf-8">${baseTag}<title>Rekap Hasil Ujian — ${esc(st.name)}</title><style>
*{box-sizing:border-box}body{font-family:'Segoe UI',Arial,sans-serif;color:#111;margin:0;padding:28px;font-size:12.5px}
.lh{display:flex;justify-content:space-between;align-items:center;border-bottom:3px double #1e3a5f;padding-bottom:10px}
.lh img{height:56px;width:56px;object-fit:contain}
.lh .brand{text-align:center;flex:1}
.lh .brand .l1{font-size:11px;color:#444}
.lh .brand .l2{font-size:22px;font-weight:800;color:#c00000;letter-spacing:1px}
.lh .brand .l3{font-size:11px;font-style:italic;color:#444}
.lh .brand .l4{font-size:10.5px;color:#333;margin-top:3px}
h1.title{text-align:center;font-size:17px;letter-spacing:2px;margin:18px 0 2px}
.subtitle{text-align:center;font-size:12px;letter-spacing:1px;color:#333;margin-bottom:16px}
.greet{margin:10px 0;text-align:justify;line-height:1.55;font-size:12.5px}
table{border-collapse:collapse;width:100%;margin:10px 0}
th,td{border:1px solid #888;padding:4px 7px;text-align:left}
th{background:#ffe08a;font-size:11.5px}.num{text-align:center;width:28px}.ctr{text-align:center}
tr.avg td{background:#cfe3f3}
.footgrid{display:flex;justify-content:flex-end;margin-top:24px}
.sig{text-align:center;font-size:12px;min-width:220px}
.sig img{height:60px;object-fit:contain;display:block;margin:2px auto}
.sig .nm{font-weight:700;border-bottom:1px solid #333;display:inline-block;min-width:170px;margin-top:4px}
@media print{body{padding:0}}
</style></head><body>
<div class="lh">
  <div class="brand">
    <div class="l1">Bimbingan Belajar</div>
    <div class="l2">${esc(compName)}</div>
    ${tagline ? `<div class="l3">${esc(tagline)}</div>` : ''}
    <div class="l4">${esc(address)}${phone ? ` &nbsp;·&nbsp; SMS/WA: ${esc(phone)}` : ''}</div>
  </div>
  ${logoUrl ? `<img src="${esc(logoUrl)}" alt="logo" onerror="this.style.display='none'">` : ''}
</div>
<h1 class="title">REKAP HASIL UJIAN SISWA</h1>
<div class="subtitle">${esc(st.programName ?? 'PROGRAM KELAS REGULER')}</div>
<div class="greet">Kepada Yth. Orang Tua/Wali <b>${esc(parentLabel)}</b> — berikut rekap seluruh ujian yang telah dikerjakan Ananda <b>${esc(st.name)}</b>${st.nis ? ` (NIS ${esc(st.nis)})` : ''}${st.school ? `, ${esc(st.school)}` : ''}:</div>
${table}
<div class="footgrid">
  <div class="sig">
    <div>Hormat Kami,</div>
    <div>${esc(signerTitle)}</div>
    ${signatureUrl ? `<img src="${esc(signatureUrl)}" alt="ttd" onerror="this.style.display='none'">` : '<div style="height:60px"></div>'}
    <div class="nm">${esc(signerName || compName)}</div>
    <div>${esc(compName)}</div>
    <div style="font-size:10px;color:#666">${dateStr}</div>
  </div>
</div>
<script>window.onload=()=>setTimeout(()=>window.print(),400)</script>
</body></html>`;
  }

  /** HTML cetak laporan hasil belajar — letterhead + tabel + grafik + ttd. */
  async renderLearningReportHtml(
    report: Awaited<ReturnType<typeof this.getStudentLearningReport>>,
    origin?: string,
  ) {
    const [companyRow, brandingRow, financeRow] = await Promise.all([
      this.prisma.appSetting.findUnique({ where: { key: 'company' } }),
      this.prisma.appSetting.findUnique({ where: { key: 'branding' } }),
      this.prisma.appSetting.findUnique({ where: { key: 'finance' } }),
    ]);
    const company = (companyRow?.value ?? {}) as Record<string, unknown>;
    const branding = (brandingRow?.value ?? {}) as Record<string, unknown>;
    const finance = (financeRow?.value ?? {}) as Record<string, unknown>;
    const compName =
      (typeof company.name === 'string' && company.name) ||
      (branding.appName as string) ||
      'Bimbel GFS';
    const tagline = (branding.tagline as string) || '';
    // Media path relatif (/api/media/…) dijadikan absolut — dokumen ini dibuka
    // lewat blob object URL, jadi path relatif tidak akan resolve.
    // Origin request prioritas (sama seperti printAssets) — appUrl cadangan.
    const appUrl = (
      (origin ?? '') || ((branding.appUrl as string) || '')
    ).replace(/\/+$/, '');
    const absUrl = (u: string) =>
      u.startsWith('/api/') && appUrl ? `${appUrl}${u}` : u;
    const logoUrl = absUrl((branding.logoUrl as string) || '');
    const address = (company.address as string) || '';
    const phone = (company.phone as string) || '';
    const signerName = (finance.receiptSignerName as string) || '';
    const signerTitle =
      (finance.receiptSignerTitle as string) || 'Penanggungjawab Operasional';
    const signatureUrl = absUrl((finance.receiptSignatureUrl as string) || '');

    const st = report.student;
    const parentLabel =
      st.parentNames.join(' & ') ||
      `Orang Tua/Wali ${st.name}`;

    const fmtPct = (v: number | null) =>
      v === null ? '' : String(Math.round(v));
    const fmtNum2 = (v: number | null) =>
      v === null ? '-' : v.toFixed(2).replace('.', ',');

    // Tabel per-seksi (Tes Kemampuan Dasar / tabel utama) — No | Kegiatan |
    // <mapel…> | JUMLAH, lalu baris Rata-rata.
    const sectionTable = (
      sec: NonNullable<typeof report.main>,
      withNo = true,
    ) => {
      const head =
        `<tr>${withNo ? '<th class="num">No</th>' : ''}<th>Kegiatan</th>` +
        sec.columns.map((c) => `<th class="ctr">${esc(c.label)}</th>`).join('') +
        `<th class="ctr">JUMLAH</th></tr>`;
      const rows = sec.rows
        .map(
          (r, i) =>
            `<tr>${withNo ? `<td class="ctr">${i + 1}</td>` : ''}<td>${esc(r.title)}</td>` +
            r.cells.map((c) => `<td class="ctr">${fmtPct(c)}</td>`).join('') +
            `<td class="ctr"><b>${fmtNum2(r.total)}</b></td></tr>`,
        )
        .join('');
      const avg =
        `<tr class="avg"><td colspan="${withNo ? 2 : 1}"><b>Rata-rata</b></td>` +
        sec.averages.map((a) => `<td class="ctr">${fmtNum2(a)}</td>`).join('') +
        `<td class="ctr"><b>${fmtNum2(sec.avgTotal)}</b></td></tr>`;
      return `<table>${head}${rows}${sec.rows.length ? avg : ''}</table>`;
    };

    // Grafik batang per kegiatan per mapel + garis jumlah (SVG murni — print aman).
    const chart = (() => {
      const sec = report.main;
      if (!sec || sec.rows.length === 0) return '';
      const W = 460;
      const H = 200;
      const padL = 30;
      const padB = 26;
      const padT = 8;
      const maxV =
        Math.max(
          ...sec.rows.flatMap((r) => r.cells.map((c) => c ?? 0)),
          100,
        ) || 100;
      const innerW = W - padL - 10;
      const innerH = H - padT - padB;
      const nGroups = sec.rows.length;
      const groupW = innerW / Math.max(nGroups, 1);
      const nBars = Math.max(sec.columns.length, 1);
      const barW = Math.min(16, (groupW * 0.7) / nBars);
      const palette = ['#4472c4', '#ed7d31', '#a5a5a5', '#ffc000', '#5b9bd5', '#70ad47', '#264478', '#9e480e'];
      const y = (v: number) => padT + innerH - (v / maxV) * innerH;
      const bars = sec.rows
        .map((r, gi) =>
          r.cells
            .map((v, ci) => {
              if (v === null) return '';
              const x =
                padL + gi * groupW + (groupW - barW * nBars) / 2 + ci * barW;
              return `<rect x="${x.toFixed(1)}" y="${y(v).toFixed(1)}" width="${barW.toFixed(1)}" height="${(padT + innerH - y(v)).toFixed(1)}" fill="${palette[ci % palette.length]}"/>`;
            })
            .join(''),
        )
        .join('');
      // Garis total dinormalisasi ke skala grafik (total dibagi jumlah kolom → rata2 %).
      const linePts = sec.rows
        .map((r, gi) => {
          const mean = r.total / Math.max(sec.columns.length, 1);
          const x = padL + gi * groupW + groupW / 2;
          return `${x.toFixed(1)},${y(Math.min(mean, maxV)).toFixed(1)}`;
        })
        .join(' ');
      const xlabels = sec.rows
        .map((r, gi) => {
          const x = padL + gi * groupW + groupW / 2;
          return `<text x="${x.toFixed(1)}" y="${(H - 8).toFixed(1)}" font-size="8" text-anchor="middle">${esc(r.title.replace(/^Simulasi\s*/i, '').slice(0, 12))}</text>`;
        })
        .join('');
      const legend = sec.columns
        .map(
          (c, i) =>
            `<span style="display:inline-block;margin-right:8px;font-size:9px"><span style="display:inline-block;width:9px;height:9px;background:${palette[i % palette.length]};margin-right:3px"></span>${esc(c.label)}</span>`,
        )
        .join('');
      return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
        <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + innerH}" stroke="#888"/>
        <line x1="${padL}" y1="${padT + innerH}" x2="${padL + innerW}" y2="${padT + innerH}" stroke="#888"/>
        <text x="4" y="${y(100).toFixed(0)}" font-size="8">100</text>
        ${bars}
        <polyline points="${linePts}" fill="none" stroke="#c00000" stroke-width="1.5"/>
        ${xlabels}
      </svg><div>${legend}<span style="font-size:9px;color:#c00000">— Rata-rata</span></div>`;
    })();

    // Tabel perbandingan pre/post — hanya bila siswa punya keduanya.
    const prePostSection = (() => {
      const pp = report.prePost;
      if (!pp) return '';
      const fmtD = (v: number | null) =>
        v === null ? '-' : `${v > 0 ? '+' : ''}${v.toFixed(1).replace('.', ',')}`;
      const deltaColor = (v: number | null) =>
        v === null ? '#666' : v > 0 ? '#1a7f37' : v < 0 ? '#c00000' : '#666';
      const fmtDateShort = (d: Date | string | null) => {
        if (!d) return '';
        const dt = new Date(d);
        return Number.isNaN(dt.getTime())
          ? ''
          : dt.toLocaleDateString('id-ID', {
              day: 'numeric',
              month: 'long',
              year: 'numeric',
            });
      };
      const rows = pp.rows
        .map(
          (r) =>
            `<tr><td>${esc(r.label)}</td>` +
            `<td class="ctr">${fmtNum2(r.pre)}</td>` +
            `<td class="ctr">${fmtNum2(r.post)}</td>` +
            `<td class="ctr" style="color:${deltaColor(r.delta)};font-weight:700">${fmtD(r.delta)}</td></tr>`,
        )
        .join('');
      const totalRow =
        `<tr class="avg"><td><b>Total (nilai ujian)</b></td>` +
        `<td class="ctr"><b>${fmtNum2(pp.totals.pre)}</b></td>` +
        `<td class="ctr"><b>${fmtNum2(pp.totals.post)}</b></td>` +
        `<td class="ctr" style="color:${deltaColor(pp.totals.delta)}"><b>${fmtD(pp.totals.delta)}</b></td></tr>`;
      return `<div class="sect" style="background:#dbe7f5">PERBANDINGAN HASIL UJIAN</div>
<p style="font-size:11px;color:#444;margin:4px 0">Ujian awal: <b>${esc(pp.preExam.title)}</b> (${esc(fmtDateShort(pp.preExam.date))}). Ujian akhir: <b>${esc(pp.postExam.title)}</b> (${esc(fmtDateShort(pp.postExam.date))}). Angka dalam persen; perubahan = akhir - awal dalam poin persen.</p>
<table><tr><th>Mapel</th><th class="ctr">Ujian Awal</th><th class="ctr">Ujian Akhir</th><th class="ctr">Perubahan</th></tr>${rows}${totalRow}</table>`;
    })();

    const dateStr = fmtDateId(new Date());
    const baseTag = appUrl ? `<base href="${esc(`${appUrl}/`)}">` : '';
    return `<!doctype html><html><head><meta charset="utf-8">${baseTag}<title>Laporan Hasil Belajar — ${esc(st.name)}</title><style>
*{box-sizing:border-box}body{font-family:'Segoe UI',Arial,sans-serif;color:#111;margin:0;padding:28px;font-size:12.5px}
.lh{display:flex;justify-content:space-between;align-items:center;border-bottom:3px double #1e3a5f;padding-bottom:10px}
.lh img{height:56px;width:56px;object-fit:contain}
.lh .brand{text-align:center;flex:1}
.lh .brand .l1{font-size:11px;color:#444}
.lh .brand .l2{font-size:22px;font-weight:800;color:#c00000;letter-spacing:1px}
.lh .brand .l3{font-size:11px;font-style:italic;color:#444}
.lh .brand .l4{font-size:10.5px;color:#333;margin-top:3px}
h1.title{text-align:center;font-size:17px;letter-spacing:2px;margin:18px 0 2px}
.subtitle{text-align:center;font-size:12px;letter-spacing:1px;color:#333;margin-bottom:16px}
.addr{margin:10px 0;font-size:12.5px}
.greet{margin:10px 0;text-align:justify;line-height:1.55;font-size:12.5px}
table.idbox{width:100%;border-collapse:collapse;margin:14px 0}
table.idbox td{padding:5px 8px;vertical-align:top;font-size:12.5px}
.nisbox{background:#cfe3f3;border:1px solid #7fa8c9;text-align:center;font-weight:800;font-size:15px;padding:10px;width:34%;color:#1e3a5f}
.nislbl{font-size:9.5px;font-weight:700;color:#fff;background:#5b9bd5;padding:3px;letter-spacing:1px;margin-bottom:6px}
table{border-collapse:collapse;width:100%;margin:10px 0}
th,td{border:1px solid #888;padding:4px 7px;text-align:left}
th{background:#ffe08a;font-size:11.5px}.num{text-align:center;width:28px}.ctr{text-align:center}
tr.avg td{background:#cfe3f3}
.sect{font-size:12.5px;font-weight:700;background:#fdeada;padding:5px 8px;margin:18px 0 4px;letter-spacing:1px}
.footgrid{display:flex;justify-content:space-between;align-items:flex-end;margin-top:18px}
.sig{text-align:center;font-size:12px;min-width:220px}
.sig img{height:60px;object-fit:contain;display:block;margin:2px auto}
.sig .nm{font-weight:700;border-bottom:1px solid #333;display:inline-block;min-width:170px;margin-top:4px}
@media print{body{padding:0}}
</style></head><body>
<div class="lh">
  <div class="brand">
    <div class="l1">Bimbingan Belajar</div>
    <div class="l2">${esc(compName)}</div>
    ${tagline ? `<div class="l3">${esc(tagline)}</div>` : ''}
    <div class="l4">${esc(address)}${phone ? ` &nbsp;·&nbsp; SMS/WA: ${esc(phone)}` : ''}</div>
  </div>
  ${logoUrl ? `<img src="${esc(logoUrl)}" alt="logo" onerror="this.style.display='none'">` : ''}
</div>
<h1 class="title">LAPORAN HASIL BELAJAR SISWA</h1>
<div class="subtitle">${esc(report.main?.programName ?? 'PROGRAM KELAS REGULER')}</div>
<div class="addr">Kepada Yth.<br>Orang Tua/Wali <b>${esc(parentLabel)}</b>${st.levelName ? ` Kelas ${esc(st.levelName)}` : ''}<br>Di Tempat</div>
<div class="greet"><i>Assalammu'alaikum Wr. Wb.</i><br>Berdasarkan hasil evaluasi terhadap proses kegiatan pembelajaran dan perkembangan belajar siswa, laporan ini berguna untuk melihat perkembangan belajar Ananda dalam mencapai target nilai. Berikut kami sampaikan laporan hasil belajar Ananda:</div>
<table class="idbox"><tr>
  <td class="nisbox" rowspan="4"><div class="nislbl">NOMOR INDUK SISWA (NIS)</div>${esc(st.nis ?? '-')}</td>
  <td style="width:14%">Nama</td><td>: ${esc(st.name)}</td>
</tr><tr><td>Sekolah</td><td>: ${esc(st.school ?? '-')}</td></tr>
<tr><td>Pil. 1</td><td>: ${esc(st.majorChoice1 ?? '-')}</td></tr>
<tr><td>Pil. 2</td><td>: ${esc(st.majorChoice2 ?? '-')}</td></tr></table>
<div class="sect">PERKEMBANGAN NILAI${report.main?.categoryLabel && report.main.categoryLabel !== 'Ujian Terpilih' ? ` ${esc(report.main.categoryLabel.toUpperCase())}` : ''} SISWA</div>
${report.basic && report.basic.rows.length ? `<div class="sect" style="background:#e2efda">TES KEMAMPUAN DASAR — ${esc(report.basic.categoryLabel.toUpperCase())}</div>${sectionTable(report.basic, false)}` : ''}
${report.main && report.main.rows.length ? sectionTable(report.main) : '<p><i>Belum ada ujian terpilih yang sudah dinilai.</i></p>'}
${prePostSection}
<div class="footgrid">
  <div>${chart}</div>
  <div class="sig">
    <div>Hormat Kami,</div>
    <div>${esc(signerTitle)}</div>
    ${signatureUrl ? `<img src="${esc(signatureUrl)}" alt="ttd" onerror="this.style.display='none'">` : '<div style="height:60px"></div>'}
    <div class="nm">${esc(signerName || compName)}</div>
    <div>${esc(compName)}</div>
    <div style="font-size:10px;color:#666">${dateStr}</div>
  </div>
</div>
<script>window.onload=()=>setTimeout(()=>window.print(),400)</script>
</body></html>`;
  }

  // =====================================================================
  // Analisis soal — chart benar/salah per nomor (paling bisa vs paling sulit)
  // =====================================================================

  /** Baris analisis: nomor soal, potongan teks, jumlah benar/salah, % benar. */
  async getQuestionAnalysisItems(examId: string, actor?: AuthenticatedUser) {
    await this.assertExamScope(actor, examId);
    const data = await this.getExamQuestionAnalytics(examId);
    const stripHtml = (s: string) =>
      String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return {
      examTitle: data.examTitle,
      items: data.questionAnalytics.map((q, i) => ({
        no: i + 1,
        label: `Soal ${i + 1}`,
        content: stripHtml(q.questionContent).slice(0, 160),
        type: q.questionType,
        attempts: q.totalAttempts,
        correct: q.correctAttempts,
        wrong: Math.max(0, q.totalAttempts - q.correctAttempts),
        accuracy: q.accuracy,
      })),
    };
  }

  /** HTML cetak analisis soal: chart akurasi + tabel termudah/tersulit. */
  async renderQuestionAnalysisHtml(analysis: Awaited<ReturnType<typeof this.getQuestionAnalysisItems>>, origin?: string) {
    const byAcc = [...analysis.items].sort((a, b) => a.accuracy - b.accuracy);
    const hardest = byAcc.slice(0, Math.min(10, byAcc.length));
    const easiest = [...analysis.items].sort((a, b) => b.accuracy - a.accuracy).slice(0, Math.min(10, byAcc.length));
    const chart = barSvg(
      analysis.items.map((it) => ({ label: it.label, value: it.accuracy })),
      { maxValue: 100, valueFmt: (v) => `${v}%` },
    );
    const tbl = (title: string, list: typeof analysis.items) =>
      `<h3>${esc(title)}</h3><table><thead><tr><th class="num">NO</th><th>SOAL</th><th class="ctr">TIPE</th><th class="ctr">DIKERJAKAN</th><th class="ctr">BENAR</th><th class="ctr">SALAH</th><th class="ctr">% BENAR</th></tr></thead><tbody>` +
      list
        .map(
          (it) =>
            `<tr><td class="ctr">${it.no}</td><td>${esc(it.content) || '-'}</td><td class="ctr">${esc(it.type)}</td><td class="ctr">${it.attempts}</td><td class="ctr ok">${it.correct}</td><td class="ctr bad">${it.wrong}</td><td class="ctr"><b>${it.accuracy}%</b></td></tr>`,
        )
        .join('') +
      `</tbody></table>`;
    return this.printDoc(
      `Analisis Soal — ${analysis.examTitle}`,
      `<div class="hdr"><div><h1>ANALISIS SOAL — ${esc(analysis.examTitle)}</h1><div class="sub">Akurasi = persen jawaban benar dari seluruh jawaban soal itu. "Paling bisa" = akurasi tertinggi, "paling sulit" = terendah.</div></div></div>` +
        `<h3>Grafik % Benar per Soal</h3>${chart}` +
        tbl('Soal paling sulit (akurasi terendah)', hardest) +
        tbl('Soal paling bisa (akurasi tertinggi)', easiest) +
        tbl('Semua soal (urut nomor)', analysis.items),
      '',
      origin,
    );
  }

  /** Export analisis soal ke .xlsx — tabel + gambar bar chart. */
  async exportExamAnalysisXlsx(examId: string, actor?: AuthenticatedUser) {
    await this.assertExamScope(actor, examId);
    const analysis = await this.getQuestionAnalysisItems(examId);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Analisis Soal');
    ws.getCell('A1').value = `ANALISIS SOAL — ${analysis.examTitle}`;
    ws.getCell('A1').font = { bold: true, size: 14 };
    ws.getCell('A2').value = 'Akurasi = % jawaban benar dari seluruh jawaban soal.';

    const head = ws.getRow(4);
    head.values = ['No', 'Soal', 'Tipe', 'Dikerjakan', 'Benar', 'Salah', '% Benar'];
    head.font = { bold: true };
    head.eachCell((c) => {
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEEEEE' } };
      c.border = { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } };
    });
    analysis.items.forEach((it, i) => {
      const r = ws.getRow(5 + i);
      r.values = [it.no, it.content, it.type, it.attempts, it.correct, it.wrong, it.accuracy];
      r.eachCell((c) => {
        c.alignment = { wrapText: true, vertical: 'top' };
        c.border = { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } };
      });
    });
    ws.getColumn(1).width = 5;
    ws.getColumn(2).width = 50;
    ws.getColumn(3).width = 14;
    for (const c of [4, 5, 6, 7]) ws.getColumn(c).width = 12;

    // Bar chart % benar sebagai gambar PNG di samping tabel.
    const imgId = wb.addImage({
      // pngjs menghasilkan Buffer tipe baru — exceljs mengetik Buffer lama.
      buffer: barPng(
        analysis.items.map((it) => ({ label: it.label, value: it.accuracy })),
        480,
        22,
      ) as unknown as import('exceljs').Image['buffer'],
      extension: 'png',
    });
    ws.addImage(imgId, {
      tl: { col: 8, row: 4 },
      ext: { width: 480, height: Math.max(60, analysis.items.length * 22) },
    });

    const buffer = await wb.xlsx.writeBuffer();
    const safe = analysis.examTitle.replace(/[^a-zA-Z0-9-_]+/g, '-').toLowerCase();
    return { buffer: Buffer.from(buffer), filename: `analisis-soal-${safe}.xlsx` };
  }
}
