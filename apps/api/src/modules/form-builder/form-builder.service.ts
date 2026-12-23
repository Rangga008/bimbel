import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../common/prisma/prisma.service';
import { WhatsAppOutboxService } from '../whatsapp/whatsapp-outbox.service';
import { SettingsService } from '../settings/settings.service';
import type {
  CreateFormQuestionDto,
  SubmitPublicFormDto,
  UpdateFormQuestionDto,
} from './dto/form-builder.dto';

const CHOICE_TYPES = new Set(['SELECT', 'RADIO', 'CHECKBOX']);
export const SUBMISSION_STATUSES = ['NEW', 'CONTACTED', 'VERIFIED', 'REJECTED'] as const;

/**
 * Formulir buku tamu / info pendaftaran dinamis — pengganti Google Form.
 * Admin finance menyusun pertanyaan; publik mengisi tanpa akun; kiriman
 * diverifikasi admin finance dan memicu notifikasi WA ke admin.
 */
@Injectable()
export class FormBuilderService {
  private readonly logger = new Logger(FormBuilderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly outbox: WhatsAppOutboxService,
    private readonly settings: SettingsService,
  ) {}

  // ------------------------------------------------------------------
  // Admin: CRUD pertanyaan
  // ------------------------------------------------------------------

  listQuestions(includeInactive = false) {
    return this.prisma.formQuestion.findMany({
      where: includeInactive ? {} : { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async createQuestion(dto: CreateFormQuestionDto) {
    this.assertOptionsValid(dto.type, dto.options);
    const maxOrder = await this.prisma.formQuestion.aggregate({
      _max: { sortOrder: true },
    });
    return this.prisma.formQuestion.create({
      data: {
        label: dto.label.trim(),
        type: dto.type,
        options: dto.options ?? undefined,
        required: dto.required ?? false,
        helpText: dto.helpText?.trim() || null,
        sortOrder: dto.sortOrder ?? (maxOrder._max.sortOrder ?? 0) + 1,
        isActive: dto.isActive ?? true,
      },
    });
  }

  async updateQuestion(id: string, dto: UpdateFormQuestionDto) {
    const existing = await this.prisma.formQuestion.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Pertanyaan tidak ditemukan.');
    const type = dto.type ?? existing.type;
    const options = dto.options !== undefined ? dto.options : (existing.options as string[] | null) ?? undefined;
    this.assertOptionsValid(type, options);
    return this.prisma.formQuestion.update({
      where: { id },
      data: {
        ...(dto.label !== undefined ? { label: dto.label.trim() } : {}),
        ...(dto.type !== undefined ? { type: dto.type } : {}),
        ...(dto.options !== undefined ? { options: dto.options } : {}),
        ...(dto.required !== undefined ? { required: dto.required } : {}),
        ...(dto.helpText !== undefined ? { helpText: dto.helpText.trim() || null } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });
  }

  async deleteQuestion(id: string) {
    const existing = await this.prisma.formQuestion.findUnique({
      where: { id },
      include: { _count: { select: { answers: true } } },
    });
    if (!existing) throw new NotFoundException('Pertanyaan tidak ditemukan.');
    // Pertanyaan yang sudah pernah dijawab tidak dihapus (riwayat kiriman
    // ikut hilang) — cukup dinonaktifkan.
    if (existing._count.answers > 0) {
      throw new BadRequestException(
        `Pertanyaan ini sudah dijawab di ${existing._count.answers} kiriman — nonaktifkan saja agar riwayat tetap terbaca.`,
      );
    }
    await this.prisma.formQuestion.delete({ where: { id } });
    return { success: true };
  }

  private assertOptionsValid(type: string, options?: string[] | null) {
    if (CHOICE_TYPES.has(type)) {
      const clean = (options ?? []).map((o) => o.trim()).filter(Boolean);
      if (!clean.length) {
        throw new BadRequestException(
          'Jenis pertanyaan pilihan (SELECT/RADIO/CHECKBOX) wajib punya minimal 1 opsi jawaban.',
        );
      }
    }
  }

  // ------------------------------------------------------------------
  // Publik: render + submit (tanpa akun, dilindungi token + honeypot)
  // ------------------------------------------------------------------

  /** Definisi publik untuk renderer — tanpa data internal. */
  async publicDefinition() {
    const questions = await this.prisma.formQuestion.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        label: true,
        type: true,
        options: true,
        required: true,
        helpText: true,
        sortOrder: true,
      },
    });
    return { questions };
  }

  private tokenSecret() {
    return (
      this.config.get<string>('REGISTER_TOKEN_SECRET') ||
      this.config.getOrThrow<string>('JWT_ACCESS_SECRET')
    );
  }

  issueToken() {
    const ts = Date.now();
    const sig = createHmac('sha256', this.tokenSecret())
      .update(`pubform:${ts}`)
      .digest('hex');
    return { token: `${ts}.${sig}`, expiresInSeconds: 7200 };
  }

  assertToken(token: string | undefined) {
    const [ts, sig] = (token ?? '').split('.');
    const t = Number(ts);
    const expected = ts
      ? createHmac('sha256', this.tokenSecret())
          .update(`pubform:${ts}`)
          .digest('hex')
      : '';
    const valid =
      !!t &&
      !!sig &&
      sig.length === expected.length &&
      timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    if (!valid) {
      throw new BadRequestException(
        'Token formulir tidak valid — muat ulang halaman lalu coba lagi.',
      );
    }
    const age = Date.now() - t;
    // Submit kilat (<2 detik) ciri khas bot; token umur maks 2 jam.
    if (age < 2_000 || age > 2 * 3_600_000) {
      throw new BadRequestException(
        'Token formulir kedaluwarsa — muat ulang halaman lalu coba lagi.',
      );
    }
  }

  async submitPublic(dto: SubmitPublicFormDto) {
    if (dto.website?.trim()) {
      throw new BadRequestException('Formulir tidak dapat diproses.');
    }
    this.assertToken(dto.token);

    const questions = await this.prisma.formQuestion.findMany({
      where: { isActive: true },
    });
    const byId = new Map(questions.map((q) => [q.id, q]));
    const normalized: { questionId: string; value: string }[] = [];

    for (const ans of dto.answers) {
      const q = byId.get(ans.questionId);
      // Jawaban untuk pertanyaan yang sudah nonaktif/dihapus diabaikan —
      // formulir di tab pengisi bisa lebih tua dari edit admin.
      if (!q) continue;
      const value = this.validateAnswerValue(q, ans.value);
      if (value !== null) normalized.push({ questionId: q.id, value });
    }

    // Semua yang wajib harus terisi.
    for (const q of questions) {
      if (!q.required) continue;
      const filled = normalized.some(
        (a) => a.questionId === q.id && a.value.trim() !== '',
      );
      if (!filled) {
        throw new BadRequestException(`"${q.label}" wajib diisi.`);
      }
    }
    if (!normalized.length && questions.length) {
      throw new BadRequestException('Formulir masih kosong.');
    }

    const submission = await this.prisma.formSubmission.create({
      data: {
        programInterest: dto.programInterest?.trim() || null,
        answers: {
          create: normalized.map((a) => ({
            questionId: a.questionId,
            value: a.value,
          })),
        },
      },
      include: { answers: { include: { question: true } } },
    });

    // Notifikasi WA ke admin — ditelan sendiri errornya, tidak boleh
    // menggagalkan kiriman yang sudah tersimpan.
    this.notifyAdminNewSubmission(submission.id).catch((err) =>
      this.logger.warn(`WA notifikasi formulir gagal: ${err}`),
    );

    return { success: true, id: submission.id };
  }

  /** Validasi + normalisasi nilai jawaban per jenis pertanyaan. */
  private validateAnswerValue(
    q: {
      type: string;
      label: string;
      options: unknown;
    },
    raw: string,
  ): string | null {
    const value = raw.trim();
    if (!value) return null;
    if (q.type === 'CHECKBOX') {
      let arr: unknown;
      try {
        arr = JSON.parse(value);
      } catch {
        throw new BadRequestException(`Jawaban "${q.label}" tidak valid.`);
      }
      if (!Array.isArray(arr) || arr.some((x) => typeof x !== 'string')) {
        throw new BadRequestException(`Jawaban "${q.label}" tidak valid.`);
      }
      const opts = new Set((q.options as string[] | null) ?? []);
      const picked = (arr as string[]).filter((x) => opts.has(x));
      return picked.length ? JSON.stringify(picked) : null;
    }
    if (CHOICE_TYPES.has(q.type)) {
      const opts = new Set((q.options as string[] | null) ?? []);
      if (!opts.has(value)) {
        throw new BadRequestException(`Pilihan "${q.label}" tidak dikenal.`);
      }
      return value;
    }
    if (q.type === 'NUMBER' && !/^-?\d+([.,]\d+)?$/.test(value)) {
      throw new BadRequestException(`"${q.label}" harus berupa angka.`);
    }
    if (q.type === 'DATE' && !/^\d{4}-\d{2}-\d{2}/.test(value) && Number.isNaN(Date.parse(value))) {
      throw new BadRequestException(`"${q.label}" harus berupa tanggal.`);
    }
    if (q.type === 'FILE') {
      // File harus URL media hasil endpoint upload kita — bukan URL bebas.
      if (!/^\/api\/media\/[0-9a-f-]{36}\/file$/.test(value) && !/^https?:\/\/[^/]+\/api\/media\/[0-9a-f-]{36}\/file$/.test(value)) {
        throw new BadRequestException(
          `File untuk "${q.label}" belum terupload dengan benar.`,
        );
      }
      return value;
    }
    return value;
  }

  /** WA ke nomor admin (setting whatsapp.adminPhone) berisi ringkasan kiriman. */
  private async notifyAdminNewSubmission(submissionId: string) {
    const wa = await this.settings.get('whatsapp', { raw: true });
    const adminPhone = (wa.adminPhone ?? '').trim();
    if (!adminPhone) return;
    const submission = await this.prisma.formSubmission.findUnique({
      where: { id: submissionId },
      include: { answers: { include: { question: true } } },
    });
    if (!submission) return;
    // Ringkas 3 jawaban teks pertama supaya admin tahu siapa yang mendaftar
    // tanpa membuka aplikasi.
    const snippets: string[] = [];
    for (const a of submission.answers) {
      if (a.question.type === 'FILE') continue;
      let v = a.value;
      if (a.question.type === 'CHECKBOX') {
        try {
          v = (JSON.parse(v) as string[]).join(', ');
        } catch {
          /* biarkan mentah */
        }
      }
      snippets.push(`${a.question.label}: ${v.slice(0, 60)}`);
      if (snippets.length >= 3) break;
    }
    await this.outbox.enqueue({
      phone: adminPhone,
      name: 'Admin',
      eventType: 'FORM_SUBMISSION_NEW',
      referenceType: 'FormSubmission',
      referenceId: submission.id,
      message:
        `Formulir pendaftaran baru masuk.\n` +
        (submission.programInterest
          ? `Minat program: ${submission.programInterest}\n`
          : '') +
        `${snippets.join('\n')}\n` +
        `Buka menu Pendaftaran di aplikasi untuk memverifikasi.`,
    });
  }

  // ------------------------------------------------------------------
  // Admin: inbox kiriman + verifikasi
  // ------------------------------------------------------------------

  async listSubmissions(args: {
    status?: string;
    search?: string;
    page: number;
    pageSize: number;
  }) {
    const { page, pageSize } = args;
    const where: Record<string, unknown> = {};
    if (args.status && (SUBMISSION_STATUSES as readonly string[]).includes(args.status)) {
      where.status = args.status;
    }
    if (args.search?.trim()) {
      where.answers = {
        some: { value: { contains: args.search.trim(), mode: 'insensitive' } },
      };
    }
    const [total, rows] = await Promise.all([
      this.prisma.formSubmission.count({ where }),
      this.prisma.formSubmission.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: page * pageSize,
        take: pageSize,
        include: {
          answers: {
            include: {
              question: { select: { id: true, label: true, type: true, sortOrder: true } },
            },
          },
          reviewedBy: { select: { name: true } },
        },
      }),
    ]);
    const counts = Object.fromEntries(
      await Promise.all(
        SUBMISSION_STATUSES.map(async (s) => [
          s,
          await this.prisma.formSubmission.count({ where: { status: s } }),
        ]),
      ),
    );
    return {
      total,
      page,
      pageSize,
      counts,
      rows: rows.map((r) => ({
        ...r,
        answers: r.answers.sort(
          (a, b) => a.question.sortOrder - b.question.sortOrder,
        ),
      })),
    };
  }

  async getSubmission(id: string) {
    const row = await this.prisma.formSubmission.findUnique({
      where: { id },
      include: {
        answers: {
          include: {
            question: { select: { id: true, label: true, type: true, sortOrder: true } },
          },
        },
        reviewedBy: { select: { name: true } },
      },
    });
    if (!row) throw new NotFoundException('Kiriman tidak ditemukan.');
    return {
      ...row,
      answers: row.answers.sort((a, b) => a.question.sortOrder - b.question.sortOrder),
    };
  }

  async reviewSubmission(
    id: string,
    reviewerId: string,
    dto: { status: 'NEW' | 'CONTACTED' | 'VERIFIED' | 'REJECTED'; reviewerNotes?: string },
  ) {
    const existing = await this.prisma.formSubmission.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Kiriman tidak ditemukan.');
    return this.prisma.formSubmission.update({
      where: { id },
      data: {
        status: dto.status,
        reviewerNotes: dto.reviewerNotes?.trim() || null,
        reviewedById: reviewerId,
        reviewedAt: new Date(),
      },
    });
  }

  async deleteSubmission(id: string) {
    const existing = await this.prisma.formSubmission.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Kiriman tidak ditemukan.');
    await this.prisma.formSubmission.delete({ where: { id } });
    return { success: true };
  }
}
