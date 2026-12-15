import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { createHash } from 'crypto';
import type { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { PermissionsGuard } from '../rbac/permissions.guard';
import { RequirePermissions } from '../rbac/permissions.decorator';
import { PERMISSION_CODES } from '../rbac/permissions.constants';
import { AuditService } from '../../common/audit/audit.service';
import { QuestionsService } from './questions.service';
import { QuestionsImportService } from './questions-import.service';
import { CreateQuestionDto, UpdateQuestionDto } from './dto/question.dto';

function ctx(req: Request) {
  return { ipAddress: req.ip, userAgent: req.headers['user-agent'] };
}

@Controller()
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class QuestionsController {
  constructor(
    private readonly questions: QuestionsService,
    private readonly importer: QuestionsImportService,
    private readonly audit: AuditService,
  ) {}

  /** Template import soal: ?format=xlsx (default)|docx, ?count=N, ?types=PG,BS,... */
  @Get('questions/import/template')
  @RequirePermissions(PERMISSION_CODES.QUESTION_MANAGE)
  async template(
    @Query('format') format: string | undefined,
    @Query('count') count: string | undefined,
    @Query('types') types: string | undefined,
    @Res() res: Response,
  ) {
    const isDocx = format === 'docx';
    const buf = isDocx
      ? await this.importer.templateDocx(count, types)
      : await this.importer.templateXlsx(count, types);
    res.setHeader(
      'Content-Type',
      isDocx
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="template-import-soal.${isDocx ? 'docx' : 'xlsx'}"`,
    );
    res.send(buf);
  }

  /**
   * Import massal soal dari Word/Excel. Field multipart: file + programId?,
   * levelId*, subjectId*, category* — semua soal diarahkan ke taksonomi itu.
   * `dryRun=1` → hanya parse + validasi, tanpa menyimpan (untuk preview).
   */
  @Post('questions/import')
  @RequirePermissions(PERMISSION_CODES.QUESTION_MANAGE)
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }),
  )
  async import(
    @UploadedFile()
    file:
      | { buffer: Buffer; mimetype: string; originalname: string; size: number }
      | undefined,
    @Body('programId') programId: string | undefined,
    @Body('levelId') levelId: string | undefined,
    @Body('subjectId') subjectId: string | undefined,
    @Body('category') category: string | undefined,
    @Body('dryRun') dryRun: string | undefined,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const isDry = dryRun === '1' || dryRun === 'true';
    const result = await this.importer.importFile(actor, file, {
      programId: programId || undefined,
      levelId: levelId || undefined,
      subjectId: subjectId || undefined,
      category: category || undefined,
      dryRun: isDry,
    });
    if (!isDry) {
      await this.audit.log({
        actorId: actor.id,
        action: 'QUESTION_IMPORTED',
        entity: 'Question',
        entityId: file?.originalname ?? 'import',
        newData: {
          file: file?.originalname,
          fileSize: file?.size,
          // Hash isi file — membedakan import ulang file yang sama persis vs
          // file berbeda dengan nama sama (kasus audit produksi Des 2026).
          fileSha256: file?.buffer
            ? createHash('sha256').update(file.buffer).digest('hex').slice(0, 16)
            : undefined,
          parsed: result.parsed,
          created: result.created,
          updated: result.updated,
          invalid: result.rows.filter((r) => !r.ok).length,
          duplicates: result.rows.filter((r) => r.duplicate).length,
          levelId,
          subjectId,
          category,
        },
        ...ctx(req),
      });
    }
    return result;
  }

  @Get('questions')
  @RequirePermissions(PERMISSION_CODES.QUESTION_VIEW)
  list(
    @CurrentUser() actor: AuthenticatedUser,
    @Query('programId') programId?: string,
    @Query('levelId') levelId?: string,
    @Query('subjectId') subjectId?: string,
    @Query('category') category?: string,
    @Query('type') type?: string,
    @Query('difficulty') difficulty?: string,
    @Query('search') search?: string,
    @Query('ids') ids?: string,
  ) {
    return this.questions.list(actor, {
      programId,
      levelId,
      subjectId,
      category,
      type,
      difficulty,
      search,
      ids,
    });
  }

  @Get('questions/summary')
  @RequirePermissions(PERMISSION_CODES.QUESTION_VIEW)
  summary(
    @CurrentUser() actor: AuthenticatedUser,
    @Query('programId') programId?: string,
    @Query('levelId') levelId?: string,
    @Query('subjectId') subjectId?: string,
  ) {
    return this.questions.getSummary(actor, { programId, levelId, subjectId });
  }

  @Get('questions/stimuli')
  @RequirePermissions(PERMISSION_CODES.QUESTION_MANAGE)
  async stimuli(
    @CurrentUser() actor: AuthenticatedUser,
    @Query('subjectId') subjectId?: string,
  ) {
    return this.questions.stimuli(actor, subjectId);
  }

  @Get('questions/stimulus-bank')
  @RequirePermissions(PERMISSION_CODES.QUESTION_MANAGE)
  async stimulusBank(
    @CurrentUser() actor: AuthenticatedUser,
    @Query('search') search?: string,
    @Query('subjectId') subjectId?: string,
  ) {
    return this.questions.stimulusBank(actor, search, subjectId);
  }

  @Post('questions/stimulus/bulk')
  @RequirePermissions(PERMISSION_CODES.QUESTION_MANAGE)
  async stimulusBulk(
    @Body() body: { ids?: string[]; stimulus?: string | null; stimulusImageUrl?: string | null },
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const ids = (body.ids ?? []).filter((x): x is string => typeof x === 'string' && !!x);
    if (!ids.length) throw new BadRequestException('Pilih minimal 1 soal.');
    const result = await this.questions.setStimulusBulk(
      actor,
      ids,
      body.stimulus?.trim() || null,
      body.stimulusImageUrl?.trim() || null,
    );
    await this.audit.log({
      actorId: actor.id,
      action: 'QUESTION_STIMULUS_BULK',
      entity: 'Question',
      entityId: ids.join(',').slice(0, 200),
      newData: { ids: ids.length, updated: result.updated, stimulus: !!body.stimulus?.trim() },
      ...ctx(req),
    });
    return result;
  }

  @Get('questions/:id')
  @RequirePermissions(PERMISSION_CODES.QUESTION_VIEW)
  get(@Param('id') id: string, @CurrentUser() actor: AuthenticatedUser) {
    return this.questions.get(id, actor);
  }

  @Post('questions')
  @RequirePermissions(PERMISSION_CODES.QUESTION_MANAGE)
  async create(
    @Body() dto: CreateQuestionDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const created = await this.questions.create(actor, dto);
    await this.audit.log({
      actorId: actor.id,
      action: 'QUESTION_CREATED',
      entity: 'Question',
      entityId: created.id,
      newData: { type: dto.type, content: dto.content, programId: dto.programId, levelId: dto.levelId },
      ...ctx(req),
    });
    return created;
  }

  @Patch('questions/:id')
  @RequirePermissions(PERMISSION_CODES.QUESTION_MANAGE)
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateQuestionDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const before = await this.questions.get(id);
    const updated = await this.questions.update(id, dto, actor);
    await this.audit.log({
      actorId: actor.id,
      action: 'QUESTION_UPDATED',
      entity: 'Question',
      entityId: id,
      oldData: { type: before.type, content: before.content },
      newData: { type: updated.type, content: updated.content },
      ...ctx(req),
    });
    return updated;
  }

  @Delete('questions/:id')
  @RequirePermissions(PERMISSION_CODES.QUESTION_MANAGE)
  async delete(
    @Param('id') id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const before = await this.questions.get(id);
    await this.questions.delete(id, actor);
    await this.audit.log({
      actorId: actor.id,
      action: 'QUESTION_DELETED',
      entity: 'Question',
      entityId: id,
      oldData: { type: before.type, content: before.content },
      ...ctx(req),
    });
    return { success: true };
  }
}