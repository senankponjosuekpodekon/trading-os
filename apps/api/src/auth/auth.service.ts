import { Injectable, ConflictException, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { UserRole } from '@prisma/client';
import type { User } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { rlsContext } from '../prisma/rls-context';
import { AuditService } from '../audit/audit.service';
import { TwoFactorService } from './two-factor.service';
import { MailService } from '../mail/mail.service';
import { FileLogger } from '../logger/file-logger.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';

@Injectable()
export class AuthService {
  private readonly REFRESH_TTL_DAYS = 30;
  private readonly MAX_FAILED_LOGINS = 5;
  private readonly LOCKOUT_MINUTES = 15;

  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private audit: AuditService,
    private twoFactor: TwoFactorService,
    private mail: MailService,
    private fileLogger: FileLogger,
  ) {}

  async register(dto: RegisterDto) {
    const exists = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (exists) throw new ConflictException('Email already registered');

    const hashed = await bcrypt.hash(dto.password, 12);
    const emailVerificationToken = crypto.randomBytes(32).toString('hex');
    const user = await this.prisma.user.create({
      data: {
        email: dto.email,
        password: hashed,
        name: dto.name,
        role: (dto.role as UserRole) ?? UserRole.TRADER,
        emailVerificationToken,
      },
    });

    // No JWT/authenticated request context exists yet for this brand-new
    // user — the RLS-enforced client would otherwise reject this insert
    // (fail-closed). We explicitly scope it to the user we just created.
    await rlsContext.run(user.id, () =>
      this.prisma.portfolio.create({
        data: {
          name: 'Mon Portfolio',
          type: 'PAPER',
          userId: user.id,
        },
      }),
    );

    const { refreshId: _refreshId, ...tokens } = await this.generateTokenPair(user.id, user.email, user.role, user.refreshTokenVersion);
    const { password: _password, ...userWithoutPassword } = user;

    const verificationUrl = `https://trading.stiamond.net/auth/verify-email?token=${emailVerificationToken}`;
    const mailResult = await this.mail.sendVerificationEmail(user.email, verificationUrl);
    this.fileLogger.log('User registered', { userId: user.id, email: user.email, verificationSent: mailResult.sent });

    return { user: userWithoutPassword, ...tokens };
  }

  async login(dto: LoginDto) {
    const user: User | null = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (!user) {
      this.fileLogger.warn('Login failed', { email: dto.email, reason: 'unknown user' });
      throw new UnauthorizedException('Invalid credentials');
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      this.fileLogger.warn('Login failed', { email: dto.email, userId: user.id, reason: 'account locked' });
      throw new UnauthorizedException('Account temporarily locked');
    }

    const valid = await bcrypt.compare(dto.password, user.password);
    if (!valid) {
      await this.recordFailedLogin(user.id);
      this.fileLogger.warn('Login failed', { email: dto.email, userId: user.id, reason: 'invalid password' });
      throw new UnauthorizedException('Invalid credentials');
    }

    if (!user.isActive) {
      this.fileLogger.warn('Login failed', { email: dto.email, userId: user.id, reason: 'account disabled' });
      throw new UnauthorizedException('Account disabled');
    }

    if (user.totpEnabled) {
      if (!dto.totpToken) throw new UnauthorizedException('2FA token required');
      if (!user.totpSecret) throw new UnauthorizedException('Invalid 2FA token');
      const verified = this.twoFactor.verifyToken(user.totpSecret, dto.totpToken);
      if (!verified) throw new UnauthorizedException('Invalid 2FA token');
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { failedLoginAttempts: 0, lockedUntil: null, lastLoginAt: new Date() },
    });

    const { refreshId: _refreshId, ...tokens } = await this.generateTokenPair(user.id, user.email, user.role, user.refreshTokenVersion);
    const { password: _password, ...userWithoutPassword } = user;
    // Same reasoning as register(): no request-scoped RLS context exists
    // during login itself, audit_logs is RLS-protected.
    await rlsContext.run(user.id, () =>
      this.audit.log({ userId: user.id, action: 'LOGIN', resource: 'auth', details: { email: dto.email } }),
    );
    this.fileLogger.log('User logged in', { userId: user.id, email: user.email });
    return { user: userWithoutPassword, ...tokens };
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('User not found');

    const valid = await bcrypt.compare(currentPassword, user.password);
    if (!valid) throw new UnauthorizedException('Current password is incorrect');

    if (newPassword.length < 8) throw new BadRequestException('Password must be at least 8 characters');

    const hashed = await bcrypt.hash(newPassword, 12);
    await this.prisma.user.update({
      where: { id: userId },
      data: { password: hashed },
    });

    await this.revokeAllUserTokens(userId);

    await rlsContext.run(userId, () =>
      this.audit.log({ userId, action: 'PASSWORD_CHANGE', resource: 'auth' }),
    );
    this.fileLogger.log('Password changed', { userId, email: user.email });

    return { success: true };
  }

  static hashResetToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  async forgotPassword(email: string) {
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) return { queued: true };

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        // Haché en base : une fuite de la table ne donne pas de jetons utilisables.
        passwordResetToken: AuthService.hashResetToken(token),
        passwordResetTokenExpires: expiresAt,
      },
    });

    const resetUrl = `https://trading.stiamond.net/auth/reset-password?token=${token}`;
    const mailResult = await this.mail.sendPasswordReset(email, resetUrl);

    this.fileLogger.log('Password reset requested', { userId: user.id, email, sent: mailResult.sent });

    return { queued: true };
  }

  async resetPassword(token: string, newPassword: string) {
    const user = await this.prisma.user.findFirst({
      where: {
        passwordResetToken: AuthService.hashResetToken(token),
        passwordResetTokenExpires: { gt: new Date() },
      },
    });
    if (!user) throw new UnauthorizedException('Invalid or expired reset token');

    if (newPassword.length < 8) throw new BadRequestException('Password must be at least 8 characters');

    const hashed = await bcrypt.hash(newPassword, 12);
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashed,
        passwordResetToken: null,
        passwordResetTokenExpires: null,
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
    });

    await this.revokeAllUserTokens(user.id);

    await rlsContext.run(user.id, () =>
      this.audit.log({ userId: user.id, action: 'PASSWORD_RESET', resource: 'auth' }),
    );
    this.fileLogger.log('Password reset completed', { userId: user.id, email: user.email });

    return { success: true };
  }

  async refresh(refreshToken: string) {
    const hash = this.hashToken(refreshToken);
    const stored = await this.prisma.refreshToken.findUnique({ where: { tokenHash: hash } });

    if (!stored || stored.expiresAt < new Date()) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    // Détection de réutilisation : un token déjà remplacé (revokedAt + replacedBy)
    // qui se représente indique un vol — révoquer toute la famille.
    if (stored.replacedBy) {
      await this.revokeAllUserTokens(stored.userId);
      throw new UnauthorizedException('Token reuse detected');
    }

    if (stored.revokedAt) {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const user = await this.prisma.user.findUnique({ where: { id: stored.userId } });
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Invalid user');
    }
    if (stored.version !== user.refreshTokenVersion) {
      await this.revokeAllUserTokens(user.id);
      throw new UnauthorizedException('Token family invalidated');
    }

    const rotate = async (client: any) => {
      const next = await this.generateTokenPair(user.id, user.email, user.role, user.refreshTokenVersion, client);
      await client.refreshToken.update({
        where: { id: stored.id, revokedAt: null },
        data: { replacedBy: next.refreshId, revokedAt: new Date() },
      });
      return next;
    };
    // Keep the unit-test seam for lightweight Prisma mocks; production always has $transaction.
    const tokens = this.prisma.$transaction
      ? await this.prisma.$transaction((tx: any) => rotate(tx))
      : await rotate(this.prisma);
    const { refreshId: _refreshId, ...publicTokens } = tokens;
    return { user: { id: user.id, email: user.email, name: user.name, role: user.role }, ...publicTokens };
  }

  async logout(refreshToken: string) {
    const hash = this.hashToken(refreshToken);
    const stored = await this.prisma.refreshToken.findUnique({ where: { tokenHash: hash } });
    if (stored) {
      await rlsContext.run(stored.userId, () =>
        this.audit.log({ userId: stored.userId, action: 'LOGOUT', resource: 'auth' }),
      );
    }
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash: hash },
      data: { revokedAt: new Date() },
    });
  }

  async revokeAllUserTokens(userId: string) {
    await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await this.prisma.user.update({
      where: { id: userId },
      data: { refreshTokenVersion: { increment: 1 } },
    });
  }

  async resendVerification(email: string) {
    const user = await this.prisma.user.findUnique({ where: { email } });
    // Réponse uniforme : ne jamais révéler si le compte existe/déjà vérifié
    if (!user || user.emailVerified) return { queued: true };

    const token = crypto.randomBytes(32).toString('hex');
    await this.prisma.user.update({
      where: { id: user.id },
      data: { emailVerificationToken: token },
    });

    const verificationUrl = `https://trading.stiamond.net/auth/verify-email?token=${token}`;
    const mailResult = await this.mail.sendVerificationEmail(email, verificationUrl);
    this.fileLogger.log('Verification email resent', { userId: user.id, email, sent: mailResult.sent });
    return { queued: true };
  }

  async verifyEmail(token: string) {
    const user = await this.prisma.user.findFirst({
      where: { emailVerificationToken: token },
    });
    if (!user) throw new UnauthorizedException('Invalid verification token');

    await this.prisma.user.update({
      where: { id: user.id },
      data: { emailVerified: true, emailVerificationToken: null },
    });
    return { success: true };
  }

  private async recordFailedLogin(userId: string) {
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { failedLoginAttempts: { increment: 1 } },
    });
    if (updated.failedLoginAttempts >= this.MAX_FAILED_LOGINS) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { lockedUntil: new Date(Date.now() + this.LOCKOUT_MINUTES * 60 * 1000) },
      });
    }
  }

  private async generateTokenPair(
    userId: string,
    email: string,
    role: string,
    refreshTokenVersion = 0,
    client: any = this.prisma,
  ) {
    const accessToken = this.jwt.sign({ sub: userId, email, role });
    const rawRefresh = crypto.randomBytes(64).toString('hex');
    const refreshHash = this.hashToken(rawRefresh);

    const refresh = await client.refreshToken.create({
      data: {
        tokenHash: refreshHash,
        userId,
        expiresAt: new Date(Date.now() + this.REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000),
        version: refreshTokenVersion,
      },
    });

    return { access_token: accessToken, refresh_token: rawRefresh, refreshId: refresh.id };
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }
}
