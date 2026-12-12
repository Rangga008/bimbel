import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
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
import { PeopleService } from './people.service';
import { ParentStudentService } from './parent-student.service';
import { CreateStudentDto } from './dto/create-student.dto';
import { UpdateStudentDto } from './dto/update-student.dto';

/** CRUD Student + daftar anak milik orang tua login. */
@Controller()
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class StudentsController {
  constructor(
    private readonly people: PeopleService,
    private readonly links: ParentStudentService,
    private readonly audit: AuditService,
  ) {}

  @Get('students')
  @RequirePermissions(PERMISSION_CODES.PEOPLE_VIEW)
  list(
    @Query('search') search?: string,
    @Query('isActive') isActive?: string,
    @Query('levelId') levelId?: string,
    @Query('groupId') groupId?: string,
    @Query('packageId') packageId?: string,
  ) {
    return this.people.listStudents({ search, isActive, levelId, groupId, packageId });
  }

  @Get('students/:id')
  @RequirePermissions(PERMISSION_CODES.PEOPLE_VIEW)
  get(@Param('id') id: string) {
    return this.people.getStudent(id);
  }

  @Post('students')
  @RequirePermissions(PERMISSION_CODES.PEOPLE_STUDENT_MANAGE)
  async create(
    @Body() dto: CreateStudentDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const created = await this.people.createStudent(dto);
    await this.audit.log({
      actorId: actor.id,
      action: 'STUDENT_CREATED',
      entity: 'Student',
      entityId: created.id,
      newData: { email: dto.email, parentIds: dto.parentIds ?? [] },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return created;
  }

  @Patch('students/:id')
  @RequirePermissions(PERMISSION_CODES.PEOPLE_STUDENT_MANAGE)
  async update(
    @Param('id') id: string,
    @Body() dto: UpdateStudentDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const before = await this.people.getStudent(id);
    const updated = await this.people.updateStudent(id, dto);
    await this.audit.log({
      actorId: actor.id,
      action: 'STUDENT_UPDATED',
      entity: 'Student',
      entityId: id,
      oldData: { isActive: before.isActive },
      newData: dto,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return updated;
  }

  /**
   * Kandidat akun siswa untuk fitur "Hubungkan Akun" — dipakai saat siswa
   * mendaftar sendiri padahal data akademiknya dibuat admin/ortu.
   */
  @Get('student-account-candidates')
  @RequirePermissions(PERMISSION_CODES.PEOPLE_STUDENT_MANAGE)
  linkCandidates(@Query('search') search?: string) {
    return this.people.findStudentAccountCandidates(search ?? '');
  }

  /**
   * Hubungkan ulang akun login lain ke data siswa ini — misal siswa yang
   * mendaftar sendiri padahal data akademiknya dibuat admin/ortu.
   */
  @Post('students/:id/link-account')
  @RequirePermissions(PERMISSION_CODES.PEOPLE_STUDENT_MANAGE)
  async linkAccount(
    @Param('id') id: string,
    @Body() body: { userId?: string },
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const userId = String(body?.userId ?? '').trim();
    if (!userId) throw new BadRequestException('userId wajib diisi.');
    const updated = await this.people.linkAccount(id, userId);
    await this.audit.log({
      actorId: actor.id,
      action: 'STUDENT_ACCOUNT_LINKED',
      entity: 'Student',
      entityId: id,
      newData: { userId },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return updated;
  }

  /** Log aktivitas siswa — absensi, ujian, latsol (halaman detail admin). */
  @Get('students/:id/activity')
  @RequirePermissions(PERMISSION_CODES.PEOPLE_VIEW)
  activity(@Param('id') id: string) {
    return this.people.studentActivity(id);
  }

  /**
   * Gabungkan siswa kembar: seluruh jejak `sourceStudentId` dipindah ke siswa
   * ini, lalu profil+akun source dihapus — login yang bertahan milik siswa ini.
   */
  @Post('students/:id/merge')
  @RequirePermissions(PERMISSION_CODES.PEOPLE_STUDENT_MANAGE)
  async merge(
    @Param('id') id: string,
    @Body() body: { sourceStudentId?: string },
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    if (!body.sourceStudentId) throw new BadRequestException('sourceStudentId wajib diisi.');
    const result = await this.people.mergeStudents(id, body.sourceStudentId);
    await this.audit.log({
      actorId: actor.id,
      action: 'STUDENT_MERGED',
      entity: 'Student',
      entityId: id,
      newData: {
        removedStudentId: result.removedStudentId,
        removedAccount: result.removedAccount,
        moved: result.moved,
        droppedExamAttempts: result.droppedExamAttempts,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return result;
  }

  /**
   * Hapus permanen — hanya siswa tanpa jejak akademik/finance.
   * Yang sudah punya histori ditolak (pakai nonaktifkan).
   */
  @Delete('students/:id')
  @RequirePermissions(PERMISSION_CODES.PEOPLE_STUDENT_MANAGE)
  async remove(
    @Param('id') id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const before = await this.people.getStudent(id);
    const result = await this.people.deleteStudent(id);
    await this.audit.log({
      actorId: actor.id,
      action: 'STUDENT_DELETED',
      entity: 'Student',
      entityId: id,
      oldData: { name: before.user.name, email: before.user.email },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return result;
  }

  /** Halaman "Anak" milik Orang Tua — hanya anak sendiri. */
  @Get('me/children')
  @RequirePermissions(PERMISSION_CODES.DASHBOARD_ORANG_TUA_VIEW)
  myChildren(@CurrentUser() actor: AuthenticatedUser) {
    return this.links.myChildren(actor.id);
  }
}
