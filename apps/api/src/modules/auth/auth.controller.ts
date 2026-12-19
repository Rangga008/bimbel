import {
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
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import type { CookieOptions, Request, Response } from 'express';
import { LoginDto } from './dto/login.dto';
import { RegisterParentDto } from './dto/register-parent.dto';
import { RegisterStudentDto } from './dto/register-student.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { AuthService, IssuedTokens } from './auth.service';
import { AuditService } from '../../common/audit/audit.service';
import { PhoneVerificationService } from '../../common/phone-verification/phone-verification.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { CurrentUser } from './current-user.decorator';
import type { AuthenticatedUser } from './types/authenticated-user.type';
import { PermissionsGuard } from '../rbac/permissions.guard';
import { RequirePermissions } from '../rbac/permissions.decorator';
import { PERMISSION_CODES } from '../rbac/permissions.constants';

const REFRESH_COOKIE_NAME = 'refresh_token';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly phoneVerification: PhoneVerificationService,
  ) {}

  private refreshCookieOptions(expiresAt: Date): CookieOptions {
    // SameSite: 'lax' (default) cukup bila web & API satu domain/site (mis.
    // app.domain.com → web, app.domain.com/api → API via reverse proxy).
    // Bila web dan API beda origin (mis. app.domain.com + api.domain.com),
    // cookie XHR butuh SameSite=None+Secure — set COOKIE_SAMESITE=none.
    const sameSiteEnv = this.config
      .get<string>('COOKIE_SAMESITE', '')
      .toLowerCase();
    const sameSite: CookieOptions['sameSite'] =
      sameSiteEnv === 'none' || sameSiteEnv === 'strict' ? sameSiteEnv : 'lax';
    const secureFlag =
      sameSite === 'none' || // None wajib Secure menurut spesifikasi browser.
      this.config.get<string>('COOKIE_SECURE', '') === 'true' ||
      (this.config.get<string>('NODE_ENV') === 'production' &&
        (this.config.get<string>('COOKIE_SECURE', 'auto') === 'auto'
          ? this.config.get<string>('CORS_ORIGIN', '').startsWith('https://')
          : false));
    return {
      httpOnly: true,
      // Jangan paksa Secure di http://localhost — browser tidak akan pernah
      // mengirim cookie Secure lewat http sehingga refresh selalu gagal (401).
      secure: secureFlag,
      sameSite,
      // Path '/' supaya cookie terkirim ke seluruh /api/* (refresh, logout,
      // dan endpoint lain bila kelak butuh baca cookie). Path lama '/auth'
      // tidak cocok dengan prefix global '/api' sehingga cookie tidak terkirim.
      path: '/',
      expires: expiresAt,
    };
  }

  private setRefreshCookie(res: Response, tokens: IssuedTokens) {
    res.cookie(
      REFRESH_COOKIE_NAME,
      tokens.refreshToken,
      this.refreshCookieOptions(tokens.refreshTokenExpiresAt),
    );
  }

  /**
   * Client native mobile (Expo) tidak punya cookie jar — sertakan refresh
   * token di body JSON hanya bila client menandai diri lewat header
   * `x-client: mobile`. Web tetap cookie-httpOnly (lebih tahan XSS).
   */
  private isMobileClient(req: Request): boolean {
    return req.headers['x-client'] === 'mobile';
  }

  private tokenPayload(req: Request, tokens: IssuedTokens) {
    return {
      accessToken: tokens.accessToken,
      user: tokens.user,
      ...(this.isMobileClient(req)
        ? {
            refreshToken: tokens.refreshToken,
            refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
          }
        : {}),
    };
  }

  /** Ambil refresh token dari cookie (web) ATAU body (mobile native). */
  private readRefreshToken(req: Request): string | null {
    const cookieToken = (
      req.cookies as Record<string, string> | undefined
    )?.[REFRESH_COOKIE_NAME];
    if (cookieToken) return cookieToken;
    const bodyToken = (req.body as { refreshToken?: string } | undefined)
      ?.refreshToken;
    return typeof bodyToken === 'string' && bodyToken ? bodyToken : null;
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  // Limit 20/menit per IP (bukan 5): sesi ujian serentak di satu jaringan
  // (mis. 50 siswa di WiFi bimbel = 1 IP publik) tetap bisa masuk, sementara
  // brute-force tetap dibatasi ketat.
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const tokens = await this.authService.login(dto.identifier, dto.password, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    this.setRefreshCookie(res, tokens);
    return this.tokenPayload(req, tokens);
  }

  /**
   * Pendaftaran mandiri orang tua dari landing page. Setelah akun dibuat,
   * langsung login — response identik dengan /auth/login supaya client bisa
   * memakai satu handler sesi.
   */
  /**
   * Token anti-bot untuk form /daftar & /daftar-siswa — POST register wajib
   * membawa token ini (umur maks 2 jam, submit minimal 2 detik setelah
   * diterbitkan). POST tanpa token = bot langsung ditolak.
   */
  @Get('register-token')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  registerToken() {
    return this.authService.issueRegisterToken();
  }

  @Post('register')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async register(
    @Body() dto: RegisterParentDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const created = await this.authService.registerParent(dto);
    await this.audit.log({
      actorId: created.userId,
      action: 'PARENT_SELF_REGISTERED',
      entity: 'Parent',
      entityId: created.parentId,
      newData: { email: dto.email },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    // Login otomatis pakai email kalau diisi, kalau tidak pakai nomor HP —
    // endpoint login sudah mendukung dua-duanya sebagai identifier.
    const tokens = await this.authService.login(
      dto.email || dto.phone || '',
      dto.password,
      {
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      },
    );
    this.setRefreshCookie(res, tokens);
    return this.tokenPayload(req, tokens);
  }

  /**
   * Pendaftaran mandiri SISWA dari luar bimbel (try out/promosi) — hanya
   * butuh nama + no HP/email + sandi. Kode yang
   * valid langsung memasukkan siswa ke kelompok sehingga ujian yang
   * ditugaskan ke kelompok itu bisa langsung dikerjakan.
   */
  @Post('register-student')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async registerStudent(
    @Body() dto: RegisterStudentDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const created = await this.authService.registerStudent(dto);
    await this.audit.log({
      actorId: created.userId,
      action: 'STUDENT_SELF_REGISTERED',
      entity: 'Student',
      entityId: created.studentId,
      newData: { groupId: created.group?.id ?? null },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    const tokens = await this.authService.login(
      dto.email || dto.phone || '',
      dto.password,
      {
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      },
    );
    this.setRefreshCookie(res, tokens);
    return this.tokenPayload(req, tokens);
  }

  /** Preview nama kelompok dari kode gabung — untuk halaman daftar siswa. */
  @Get('group-join/:code')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  groupJoinInfo(@Param('code') code: string) {
    return this.authService.groupJoinInfo(code);
  }

  /**
   * Minta kode OTP reset password — `identifier` bisa email ATAU nomor HP;
   * kanal kirim (email/WhatsApp) dipilih di AuthService. Selalu 200 dengan
   * respons generik agar tidak membocorkan akun yang terdaftar.
   */
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  async forgotPassword(@Body() dto: ForgotPasswordDto, @Req() req: Request) {
    const origin =
      typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    return this.authService.requestPasswordReset(
      dto.identifier ?? dto.email ?? '',
      origin,
    );
  }

  /**
   * Cek ketersediaan email / nomor HP — dipakai form pendaftaran & admin untuk
   * menampilkan peringatan "sudah dipakai" sebelum submit. Tetap hanya
   * boolean per field, dan di-throttle ketat supaya tidak praktis dipakai
   * enumerasi massal.
   */
  @Get('check-availability')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  async checkAvailability(
    @Query('email') email?: string,
    @Query('phone') phone?: string,
    @Query('excludeUserId') excludeUserId?: string,
  ) {
    return this.authService.checkAvailability(email, phone, excludeUserId);
  }

  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(
      { token: dto.token, identifier: dto.identifier, otp: dto.otp },
      dto.newPassword,
    );
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  // Limit 300/menit per IP (bukan 20): refresh adalah endpoint rotasi —
  // butuh token valid yang belum kedaluwarsa, jadi nilai brute-force-nya rendah.
  // Sebaliknya skenario sah memang masif: puluhan siswa ujian serentak di satu
  // WiFi bimbel (1 IP publik) dan token akses 15 menit kedaluwarsa hampir
  // berbarengan. 20/menit pernah menendang siswa massal di tengah ujian.
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const rawRefreshToken = this.readRefreshToken(req);
    if (!rawRefreshToken) {
      return { accessToken: null, user: null };
    }
    const tokens = await this.authService.refresh(rawRefreshToken, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    this.setRefreshCookie(res, tokens);
    return this.tokenPayload(req, tokens);
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const rawRefreshToken = this.readRefreshToken(req);
    await this.authService.logout(rawRefreshToken ?? undefined);
    // Hapus cookie baru (path /) + sisa cookie lama dari rilis sebelumnya
    // (path /auth dan /api/auth) agar sesi benar-benar bersih di browser.
    // sameSite/secure harus cocok dengan cookie yang diset, kalau tidak
    // browser bisa menolak penghapusan (mis. SameSite=None; Secure).
    const opts = this.refreshCookieOptions(new Date(0));
    res.clearCookie(REFRESH_COOKIE_NAME, { ...opts, expires: undefined });
    res.clearCookie(REFRESH_COOKIE_NAME, { path: '/api/auth' });
    res.clearCookie(REFRESH_COOKIE_NAME, { path: '/auth' });
    return { success: true };
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  me(@CurrentUser() user: AuthenticatedUser) {
    return { user };
  }

  /**
   * Login sebagai akun lain (impersonate) — hanya pemegang izin
   * users.manage dari Manajemen Akun. Mengembalikan access token akun
   * target TANPA refresh cookie (sesi pendek, tak bisa diperpanjang
   * diam-diam) — selalu tercatat di audit log.
   */
  @Post('impersonate/:userId')
  @UseGuards(JwtAuthGuard, PermissionsGuard)
  @RequirePermissions(PERMISSION_CODES.USERS_MANAGE)
  @HttpCode(HttpStatus.OK)
  async impersonate(
    @Param('userId') targetUserId: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const out = await this.authService.impersonate(targetUserId);
    await this.audit.log({
      actorId: actor.id,
      action: 'USER_IMPERSONATE',
      entity: 'User',
      entityId: targetUserId,
      newData: { target: out.user.email },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return out;
  }

  /**
   * Status verifikasi nomor HP user yang sedang login — dipakai banner
   * "verifikasi no HP" di shell siswa/ortu.
   */
  @Get('phone-verification/status')
  @UseGuards(JwtAuthGuard)
  phoneVerificationStatus(@CurrentUser() user: AuthenticatedUser) {
    return this.phoneVerification.status(user.id);
  }

  /** Kirim kode OTP 6 digit ke WhatsApp nomor HP user (rate-limit 60 detik). */
  @Post('phone-verification/send')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 4, ttl: 60_000 } })
  sendPhoneVerification(@CurrentUser() user: AuthenticatedUser) {
    return this.phoneVerification.send(user.id);
  }

  /** Cocokkan kode OTP — berhasil menandai nomor HP user terverifikasi. */
  @Post('phone-verification/confirm')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  confirmPhoneVerification(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: { code?: string },
  ) {
    return this.phoneVerification.confirm(user.id, dto.code ?? '');
  }

  /**
   * Profil mandiri (semua role): GET = data segar termasuk nomor HP;
   * PATCH = ubah nama/nomor HP sendiri.
   */
  @Get('profile')
  @UseGuards(JwtAuthGuard)
  profile(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.getProfile(user.id);
  }

  @Patch('profile')
  @UseGuards(JwtAuthGuard)
  async updateProfile(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateProfileDto,
    @Req() req: Request,
  ) {
    const updated = await this.authService.updateProfile(user.id, dto);
    await this.audit.log({
      actorId: user.id,
      action: 'PROFILE_UPDATED',
      entity: 'User',
      entityId: user.id,
      newData: {
        name: dto.name,
        phone: dto.phone,
        majorChoice1: dto.majorChoice1,
        majorChoice2: dto.majorChoice2,
      },
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return updated;
  }

  /**
   * Foto profil self-service (semua role) — multipart field `file`.
   * Hanya menyentuh user yang sedang login; tidak ada parameter userId.
   */
  @Post('profile/photo')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 8 * 1024 * 1024 } }),
  )
  async updateAvatar(
    @CurrentUser() user: AuthenticatedUser,
    @UploadedFile()
    file:
      | {
          buffer: Buffer;
          mimetype: string;
          originalname: string;
          size: number;
        }
      | undefined,
    @Req() req: Request,
  ) {
    const updated = await this.authService.updateAvatar(user.id, file);
    await this.audit.log({
      actorId: user.id,
      action: 'PROFILE_PHOTO_UPDATED',
      entity: 'User',
      entityId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return updated;
  }

  @Delete('profile/photo')
  @UseGuards(JwtAuthGuard)
  async removeAvatar(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.removeAvatar(user.id);
  }

  /**
   * Ubah kata sandi mandiri (Profil semua role). Setelah sukses, semua refresh
   * token direvoke — client harus mengarahkan user login ulang.
   */
  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async changePassword(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ChangePasswordDto,
    @Req() req: Request,
  ) {
    const result = await this.authService.changePassword(
      user.id,
      dto.currentPassword,
      dto.newPassword,
    );
    await this.audit.log({
      actorId: user.id,
      action: 'PASSWORD_CHANGED',
      entity: 'User',
      entityId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
    return result;
  }
}
