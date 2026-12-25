import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { PermissionsGuard } from '../rbac/permissions.guard';
import { RequirePermissions } from '../rbac/permissions.decorator';
import { PERMISSION_CODES } from '../rbac/permissions.constants';
import { AuditService } from '../../common/audit/audit.service';
import { ExamAttemptsService } from './exam-attempts.service';
import { ExamAutoSubmitService } from './exam-auto-submit.service';
import { SaveExamAnswerDto, SaveManualScoresDto, SubmitExamDto } from './dto/exam-attempt.dto';

@Controller()
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ExamAttemptsController {
  constructor(
    private readonly attempts: ExamAttemptsService,
    private readonly autoSubmit: ExamAutoSubmitService,
    private readonly audit: AuditService,
  ) {}

  @Post('exam-attempts/start')
  @RequirePermissions(PERMISSION_CODES.EXAM_ATTEMPT)
  start(
    @CurrentUser() user: AuthenticatedUser,
    @Body('examId') examId: string,
  ) {
    return this.attempts.start(user.id, examId, user);
  }

  // Route statis harus didaftarkan sebelum ':id' supaya tidak tertangkap sebagai param id.
  @Get('exam-attempts/locked')
  @RequirePermissions(PERMISSION_CODES.EXAM_PROCTOR_UNLOCK)
  getLockedAttempts() {
    return this.attempts.getLockedAttempts();
  }

  /** Siapa yang sedang mengerjakan ujian sekarang — dialog dashboard. */
  @Get('exam-attempts/live')
  @RequirePermissions(PERMISSION_CODES.EXAM_VIEW)
  getLiveAttempts(@CurrentUser() actor: AuthenticatedUser) {
    return this.attempts.getLiveAttempts(actor);
  }

  @Get('exam-attempts/:id')
  @RequirePermissions(PERMISSION_CODES.EXAM_ATTEMPT)
  getDetail(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.attempts.getAttemptDetail(user.id, id);
  }

  /** Mulai subtes — timer subtes berjalan mulai request ini. */
  @Post('exam-attempts/:id/subtes/:subtesId/start')
  @RequirePermissions(PERMISSION_CODES.EXAM_ATTEMPT)
  startSubtes(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') attemptId: string,
    @Param('subtesId') subtesId: string,
  ) {
    return this.attempts.startSubtes(user.id, attemptId, subtesId);
  }

  /** Kumpulkan subtes — terkunci & membuka subtes berikutnya. */
  @Post('exam-attempts/:id/subtes/:subtesId/submit')
  @RequirePermissions(PERMISSION_CODES.EXAM_ATTEMPT)
  submitSubtes(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') attemptId: string,
    @Param('subtesId') subtesId: string,
  ) {
    return this.attempts.submitSubtes(user.id, attemptId, subtesId);
  }

  @Put('exam-attempts/:id/answers/:questionId')
  @RequirePermissions(PERMISSION_CODES.EXAM_ATTEMPT)
  saveAnswer(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') attemptId: string,
    @Param('questionId') questionId: string,
    @Body() dto: SaveExamAnswerDto,
  ) {
    return this.attempts.saveAnswer(user.id, attemptId, questionId, dto);
  }

  @Post('exam-attempts/:id/submit')
  @RequirePermissions(PERMISSION_CODES.EXAM_ATTEMPT)
  async submit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() _dto: SubmitExamDto,
    @Req() req: Request,
  ) {
    const submitted = await this.attempts.submit(user.id, id, _dto);
    await this.audit.log({
      actorId: user.id,
      action: 'EXAM_ATTEMPT_SUBMITTED',
      entity: 'ExamAttempt',
      entityId: id,
      newData: {
        score: submitted?.score,
        lateByMs: submitted?.lateByMs,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return submitted;
  }

  @Get('exams/:examId/my-attempts')
  @RequirePermissions(PERMISSION_CODES.EXAM_ATTEMPT)
  getMyAttempts(
    @CurrentUser() user: AuthenticatedUser,
    @Param('examId') examId: string,
  ) {
    return this.attempts.getStudentAttempts(user.id, examId);
  }

  @Get('exams/:examId/attempts')
  @RequirePermissions(PERMISSION_CODES.EXAM_VIEW)
  getExamAttempts(
    @Param('examId') examId: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.attempts.getExamAttempts(examId, actor);
  }

  /**
   * Grid input nilai manual (ujian kertas): kolom subtes/mapel + siswa
   * anggota kelompok target beserta nilai yang sudah terinput.
   */
  @Get('exams/:examId/manual-entry')
  @RequirePermissions(PERMISSION_CODES.EXAM_MANAGE)
  getManualEntry(
    @Param('examId') examId: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.attempts.getManualEntry(examId, actor);
  }

  /** Pencarian siswa untuk fitur "tambah siswa" di grid input nilai. */
  @Get('exams/:examId/manual-entry/candidates')
  @RequirePermissions(PERMISSION_CODES.EXAM_MANAGE)
  searchManualEntryCandidates(
    @Param('examId') examId: string,
    @Query('search') search: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.attempts.searchManualEntryCandidates(examId, search ?? '', actor);
  }

  /** Simpan nilai manual batch — upsert attempt manual per siswa. */
  @Post('exams/:examId/manual-entry')
  @RequirePermissions(PERMISSION_CODES.EXAM_MANAGE)
  async saveManualEntry(
    @Param('examId') examId: string,
    @Body() dto: SaveManualScoresDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const result = await this.attempts.saveManualScores(examId, dto, actor);
    await this.audit.log({
      actorId: actor.id,
      action: 'EXAM_MANUAL_SCORES_SAVED',
      entity: 'Exam',
      entityId: examId,
      newData: { saved: result.saved, failed: result.failed },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return result;
  }

  /** Detail jawaban attempt untuk koreksi manual (esai/isian singkat). */
  @Get('exam-attempts/:id/review')
  @RequirePermissions(PERMISSION_CODES.EXAM_VIEW)
  getReview(@Param('id') id: string, @CurrentUser() actor: AuthenticatedUser) {
    return this.attempts.getAttemptReview(id, actor);
  }

  /**
   * Koreksi skor satu soal — dipakai proctoring untuk esai/isian singkat.
   * Skor dibatasi 0..poin soal; total attempt dihitung ulang otomatis.
   */
  @Patch('exam-attempts/:id/answers/:questionId/grade')
  @RequirePermissions(PERMISSION_CODES.EXAM_MANAGE)
  async gradeAnswer(
    @Param('id') id: string,
    @Param('questionId') questionId: string,
    @Body('score') score: number,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const result = await this.attempts.gradeAnswer(
      id,
      questionId,
      Number(score),
      actor,
    );
    await this.audit.log({
      actorId: actor.id,
      action: 'EXAM_ANSWER_GRADED',
      entity: 'ExamAttempt',
      entityId: id,
      newData: { questionId, ...result },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return result;
  }

  /**
   * Reset sesi pengerjaan siswa — hapus attempt (jawaban + progres subtes
   * ikut terhapus) sehingga siswa bisa mengulang ujian dari awal.
   */
  /**
   * Kumpulkan paksa attempt siswa — jawaban apa adanya dinilai. Untuk siswa
   * yang pulang tanpa mengumpulkan / attempt menggantung.
   */
  @Post('exam-attempts/:id/force-submit')
  @RequirePermissions(PERMISSION_CODES.EXAM_MANAGE)
  async forceSubmitAttempt(
    @Param('id') id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const result = await this.attempts.forceSubmitAttempt(id, actor);
    await this.audit.log({
      actorId: actor.id,
      action: 'EXAM_ATTEMPT_FORCE_SUBMIT',
      entity: 'ExamAttempt',
      entityId: id,
      newData: result,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return result;
  }

  @Delete('exam-attempts/:id')
  @RequirePermissions(PERMISSION_CODES.EXAM_MANAGE)
  async resetAttempt(
    @Param('id') id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const result = await this.attempts.resetAttempt(id, actor);
    await this.audit.log({
      actorId: actor.id,
      action: 'EXAM_ATTEMPT_RESET',
      entity: 'ExamAttempt',
      entityId: id,
      newData: result,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return result;
  }

  @Post('exams/:id/end')
  @RequirePermissions(PERMISSION_CODES.EXAM_MANAGE)
  async endExam(
    @Param('id') examId: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const result = await this.attempts.endExam(examId, actor);
    await this.audit.log({
      actorId: actor.id,
      action: 'EXAM_ENDED',
      entity: 'Exam',
      entityId: examId,
      newData: result,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return result;
  }

  @Post('exam-auto-submit/trigger')
  @RequirePermissions(PERMISSION_CODES.EXAM_MANAGE)
  async triggerAutoSubmit(
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const result = await this.autoSubmit.triggerManualCheck();
    await this.audit.log({
      actorId: actor.id,
      action: 'EXAM_AUTO_SUBMIT_TRIGGERED',
      entity: 'ExamAttempt',
      entityId: '*',
      newData: { result },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return result;
  }
}
