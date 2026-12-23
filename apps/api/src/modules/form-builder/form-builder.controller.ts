import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { PermissionsGuard } from '../rbac/permissions.guard';
import { RequirePermissions } from '../rbac/permissions.decorator';
import { PERMISSION_CODES } from '../rbac/permissions.constants';
import { AuditService } from '../../common/audit/audit.service';
import { MediaService } from '../media/media.service';
import { FormBuilderService } from './form-builder.service';
import {
  CreateFormQuestionDto,
  ReviewFormSubmissionDto,
  SubmitPublicFormDto,
  UpdateFormQuestionDto,
} from './dto/form-builder.dto';

/**
 * Endpoint publik formulir info pendaftaran — tanpa login, dilindungi
 * throttler + token anti-bot + honeypot. Menggantikan Google Form buku tamu.
 */
@Controller('public/registration-form')
export class PublicFormController {
  constructor(
    private readonly forms: FormBuilderService,
    private readonly media: MediaService,
  ) {}

  /** Definisi pertanyaan aktif untuk renderer formulir publik. */
  @Get()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  definition() {
    return this.forms.publicDefinition();
  }

  @Get('token')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  token() {
    return this.forms.issueToken();
  }

  /**
   * Upload file untuk pertanyaan jenis FILE — disimpan sebagai aset media
   * kategori FINANCE tanpa akun (anonim). Jenis/ukuran divalidasi MediaService.
   */
  @Post('upload')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }),
  )
  async upload(
    @UploadedFile()
    file:
      | {
          buffer: Buffer;
          mimetype: string;
          originalname: string;
          size: number;
        }
      | undefined,
    @Body('token') token?: string,
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('File kosong atau tidak terbaca.');
    }
    // Token tidak hangus sekali pakai (stateless HMAC) — upload dan submit
    // memakai token yang sama; validasi penuh di sini.
    this.forms.assertToken(token);
    const saved = await this.media.saveBuffer(file.buffer, {
      mime: file.mimetype,
      originalName: file.originalname,
      uploadedById: null,
      category: 'FINANCE',
      dedupe: false,
    });
    return { url: `/api/media/${saved.id}/file` };
  }

  @Post('submit')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  submit(@Body() dto: SubmitPublicFormDto) {
    return this.forms.submitPublic(dto);
  }
}

/**
 * Admin: susun pertanyaan formulir (finance) + inbox kiriman pendaftar.
 * Melihat kiriman cukup enrollment.view (academic & finance); verifikasi
 * dan kelola pertanyaan butuh enrollment.review (finance).
 */
@Controller()
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class FormBuilderController {
  constructor(
    private readonly forms: FormBuilderService,
    private readonly audit: AuditService,
  ) {}

  // ---- Pertanyaan ----

  @Get('form-builder/questions')
  @RequirePermissions(PERMISSION_CODES.REGISTRATION_FORM_VIEW)
  questions(@Query('all') all?: string) {
    return this.forms.listQuestions(all === '1' || all === 'true');
  }

  @Post('form-builder/questions')
  @RequirePermissions(PERMISSION_CODES.REGISTRATION_FORM_MANAGE)
  async createQuestion(
    @Body() dto: CreateFormQuestionDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const created = await this.forms.createQuestion(dto);
    await this.audit.log({
      actorId: actor.id,
      action: 'FORM_QUESTION_CREATED',
      entity: 'FormQuestion',
      entityId: created.id,
      newData: { label: dto.label, type: dto.type },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return created;
  }

  @Patch('form-builder/questions/:id')
  @RequirePermissions(PERMISSION_CODES.REGISTRATION_FORM_MANAGE)
  async updateQuestion(
    @Param('id') id: string,
    @Body() dto: UpdateFormQuestionDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const updated = await this.forms.updateQuestion(id, dto);
    await this.audit.log({
      actorId: actor.id,
      action: 'FORM_QUESTION_UPDATED',
      entity: 'FormQuestion',
      entityId: id,
      newData: dto as unknown as Record<string, unknown>,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return updated;
  }

  @Delete('form-builder/questions/:id')
  @RequirePermissions(PERMISSION_CODES.REGISTRATION_FORM_MANAGE)
  async deleteQuestion(
    @Param('id') id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const result = await this.forms.deleteQuestion(id);
    await this.audit.log({
      actorId: actor.id,
      action: 'FORM_QUESTION_DELETED',
      entity: 'FormQuestion',
      entityId: id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return result;
  }

  // ---- Kiriman ----

  @Get('form-submissions')
  @RequirePermissions(PERMISSION_CODES.REGISTRATION_FORM_VIEW)
  submissions(
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.forms.listSubmissions({
      status,
      search,
      page: Math.max(0, Number(page) || 0),
      pageSize: Math.min(100, Math.max(1, Number(pageSize) || 10)),
    });
  }

  @Get('form-submissions/:id')
  @RequirePermissions(PERMISSION_CODES.REGISTRATION_FORM_VIEW)
  submission(@Param('id') id: string) {
    return this.forms.getSubmission(id);
  }

  @Patch('form-submissions/:id/review')
  @RequirePermissions(PERMISSION_CODES.REGISTRATION_FORM_MANAGE)
  async review(
    @Param('id') id: string,
    @Body() dto: ReviewFormSubmissionDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const updated = await this.forms.reviewSubmission(id, actor.id, dto);
    await this.audit.log({
      actorId: actor.id,
      action: 'FORM_SUBMISSION_REVIEWED',
      entity: 'FormSubmission',
      entityId: id,
      newData: { status: dto.status },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return updated;
  }

  @Delete('form-submissions/:id')
  @RequirePermissions(PERMISSION_CODES.REGISTRATION_FORM_MANAGE)
  async deleteSubmission(
    @Param('id') id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const result = await this.forms.deleteSubmission(id);
    await this.audit.log({
      actorId: actor.id,
      action: 'FORM_SUBMISSION_DELETED',
      entity: 'FormSubmission',
      entityId: id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return result;
  }
}
