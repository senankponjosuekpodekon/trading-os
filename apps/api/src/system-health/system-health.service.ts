import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { PrismaSystemService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EngineHttpService } from '../engine/engine-http.service';
import { CronConfigService } from '../admin/cron-config.service';

export interface HealthCheckResult {
  name: string;
  status: 'ok' | 'warning' | 'critical';
  message: string;
  details?: Record<string, any>;
}

@Injectable()
export class SystemHealthService {
  private readonly logger = new Logger(SystemHealthService.name);
  private lastAlertTime = new Map<string, Date>();
  private readonly alertCooldownMs = 30 * 60 * 1000;
  private readonly cronStatus = new Map<string, { lastRun: Date; lastStatus: 'ok' | 'error'; lastError?: string }>();

  constructor(
    private prismaSystem: PrismaSystemService,
    private http: HttpService,
    private config: ConfigService,
    private notifications: NotificationsService,
    private engineHttp: EngineHttpService,
    private cronConfig: CronConfigService,
  ) {}

  private async _run(name: string, fn: () => Promise<void>): Promise<void> {
    const enabled = await this.cronConfig.isEnabled(name);
    if (!enabled) return;
    if (!(await this.cronConfig.acquireLock(name))) return;

    try {
      await fn();
      await this.cronConfig.setLastRun(name);
    } catch (error) {
      await this.cronConfig.setLastError(name, (error as Error)?.message ?? 'Unknown error');
      throw error;
    } finally {
      await this.cronConfig.releaseLock(name);
    }
  }

  @Cron('*/15 * * * *')
  async runHealthChecks() {
    await this._run('SYSTEM_HEALTH_ENABLED', async () => {
      const results: HealthCheckResult[] = [];
      results.push(await this.checkEngine());
      results.push(await this.checkDatabase());
      results.push(await this.checkAssetsAndStrategies());
      results.push(await this.checkRecentSignals());

      const criticals = results.filter((r) => r.status === 'critical');
      const warnings = results.filter((r) => r.status === 'warning');

      if (criticals.length > 0 || warnings.length > 0) {
        this.logger.warn(
          `Health checks: ${criticals.length} critical, ${warnings.length} warning`,
        );
        await this.alertSuperAdmins(results);
      } else {
        this.logger.log('Health checks: all OK');
      }
      this.recordCronRun('health-checks', 'ok');
    });
  }

  private async checkEngine(): Promise<HealthCheckResult> {
    const engineUrl = this.config.get<string>('ENGINE_URL') ?? 'http://localhost:8000';
    const circuitState = this.engineHttp.getCircuitState();
    
    if (circuitState === 'OPEN') {
      return {
        name: 'engine',
        status: 'critical',
        message: 'Engine circuit breaker OPEN — too many failures',
        details: { url: engineUrl, circuitState },
      };
    }
    
    try {
      const res = await firstValueFrom(
        this.http.get(`${engineUrl}/health`, { timeout: 5000 }),
      );
      if (res.data?.status === 'ok') {
        return { name: 'engine', status: 'ok', message: 'Engine healthy', details: { circuitState } };
      }
      return { name: 'engine', status: 'warning', message: `Engine responded: ${JSON.stringify(res.data)}`, details: { circuitState } };
    } catch (err: any) {
      return {
        name: 'engine',
        status: 'critical',
        message: `Engine unreachable: ${err.message}`,
        details: { url: engineUrl, circuitState },
      };
    }
  }

  private async checkDatabase(): Promise<HealthCheckResult> {
    try {
      await this.prismaSystem.$queryRaw`SELECT 1`;
      return { name: 'database', status: 'ok', message: 'Database connected' };
    } catch (err: any) {
      return {
        name: 'database',
        status: 'critical',
        message: `Database unreachable: ${err.message}`,
      };
    }
  }

  private async checkAssetsAndStrategies(): Promise<HealthCheckResult> {
    try {
      const [assetCount, strategyCount] = await Promise.all([
        this.prismaSystem.asset.count({ where: { isActive: true } }),
        this.prismaSystem.strategy.count({ where: { isActive: true } }),
      ]);

      if (assetCount === 0 && strategyCount === 0) {
        return {
          name: 'seed',
          status: 'critical',
          message: 'No active assets and no active strategies — seed was never run',
          details: { assets: assetCount, strategies: strategyCount },
        };
      }
      if (assetCount === 0) {
        return {
          name: 'assets',
          status: 'critical',
          message: 'No active assets in database — crons will skip scans',
          details: { count: assetCount },
        };
      }
      if (strategyCount === 0) {
        return {
          name: 'strategies',
          status: 'warning',
          message: 'No active strategies in database',
          details: { count: strategyCount },
        };
      }
      return {
        name: 'seed',
        status: 'ok',
        message: `${assetCount} active assets, ${strategyCount} active strategies`,
        details: { assets: assetCount, strategies: strategyCount },
      };
    } catch (err: any) {
      return {
        name: 'seed',
        status: 'critical',
        message: `Cannot query assets/strategies: ${err.message}`,
      };
    }
  }

  private async checkRecentSignals(): Promise<HealthCheckResult> {
    try {
      const sixHoursAgo = new Date(Date.now() - 6 * 60 * 60 * 1000);
      const recentCount = await this.prismaSystem.signal.count({
        where: { createdAt: { gte: sixHoursAgo } },
      });

      if (recentCount === 0) {
        // Escalade : un silence >24h n'est pas une "absence de signaux",
        // c'est un pipeline probablement mort (cf. fuite de pools déc. —
        // 11 jours de silence alors que le warning 6h se perdait dans le bruit).
        const last = await this.prismaSystem.signal.findFirst({
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        });
        const silenceH = last
          ? (Date.now() - last.createdAt.getTime()) / 3600000
          : null;
        // Cause côté moteur : entonnoir du dernier scan (pourquoi NEUTRAL ?).
        let funnel: unknown = null;
        try {
          funnel = await this.engineHttp.get('/scan/funnel', { timeout: 5000 });
        } catch {
          funnel = 'engine_unreachable';
        }
        if (silenceH === null || silenceH > 24) {
          return {
            name: 'signals',
            status: 'critical',
            message: `No signals for ${silenceH === null ? 'unknown' : Math.round(silenceH)}h — pipeline down, investigate providers/crons`,
            details: { since: sixHoursAgo.toISOString(), lastSignalAt: last?.createdAt, engineFunnel: funnel },
          };
        }
        return {
          name: 'signals',
          status: 'warning',
          message: 'No signals generated in the last 6 hours — check crons and engine',
          details: { since: sixHoursAgo.toISOString(), lastSignalAt: last?.createdAt ?? null, engineFunnel: funnel },
        };
      }
      return {
        name: 'signals',
        status: 'ok',
        message: `${recentCount} signals in last 6h`,
      };
    } catch (err: any) {
      return {
        name: 'signals',
        status: 'warning',
        message: `Cannot query recent signals: ${err.message}`,
      };
    }
  }

  private async alertSuperAdmins(results: HealthCheckResult[]) {
    const checkKey = results.map((r) => r.name).join(',');
    const lastAlert = this.lastAlertTime.get(checkKey);
    if (lastAlert && Date.now() - lastAlert.getTime() < this.alertCooldownMs) {
      return;
    }
    this.lastAlertTime.set(checkKey, new Date());

    const superAdmins = await this.prismaSystem.user.findMany({
      where: { role: 'SUPER_ADMIN', isActive: true },
      select: { id: true, email: true, name: true },
    });

    if (superAdmins.length === 0) {
      this.logger.error('No SUPER_ADMIN found to alert — create one via seed');
      return;
    }

    const criticals = results.filter((r) => r.status === 'critical');
    const warnings = results.filter((r) => r.status === 'warning');
    const title = `System Health: ${criticals.length} critical, ${warnings.length} warning`;
    const message = [
      ...criticals.map((r) => `[CRITICAL] ${r.name}: ${r.message}`),
      ...warnings.map((r) => `[WARNING] ${r.name}: ${r.message}`),
    ].join('\n');

    for (const admin of superAdmins) {
      this.notifications.push({
        userId: admin.id,
        type: 'SYSTEM',
        title,
        message,
        data: { results, timestamp: new Date().toISOString() },
      });
    }

    this.logger.warn(`Alerted ${superAdmins.length} super admin(s): ${title}`);
  }

  async getHealthSummary(): Promise<{ status: string; checks: HealthCheckResult[]; timestamp: string }> {
    const checks: HealthCheckResult[] = [];
    checks.push(await this.checkEngine());
    checks.push(await this.checkDatabase());
    checks.push(await this.checkAssetsAndStrategies());
    checks.push(await this.checkRecentSignals());

    const hasCritical = checks.some((c) => c.status === 'critical');
    const hasWarning = checks.some((c) => c.status === 'warning');

    return {
      status: hasCritical ? 'critical' : hasWarning ? 'warning' : 'ok',
      checks,
      timestamp: new Date().toISOString(),
    };
  }

  recordCronRun(name: string, status: 'ok' | 'error', error?: string) {
    this.cronStatus.set(name, { lastRun: new Date(), lastStatus: status, lastError: error });
  }

  getCronStatus(): Record<string, { lastRun: string; lastStatus: string; lastError?: string }> {
    const result: Record<string, any> = {};
    for (const [name, status] of this.cronStatus.entries()) {
      result[name] = {
        lastRun: status.lastRun.toISOString(),
        lastStatus: status.lastStatus,
        lastError: status.lastError,
      };
    }
    return result;
  }

  async getDataFlow() {
    const [assets, strategies, signals24h, signals7d, positions, signalLogs, features] = await Promise.all([
      this.prismaSystem.asset.count({ where: { isActive: true } }),
      this.prismaSystem.strategy.count({ where: { isActive: true } }),
      this.prismaSystem.signal.count({ where: { createdAt: { gte: new Date(Date.now() - 86400000) } } }),
      this.prismaSystem.signal.count({ where: { createdAt: { gte: new Date(Date.now() - 7 * 86400000) } } }),
      this.prismaSystem.position.count({ where: { status: { in: ['OPEN', 'PARTIAL', 'PARTIAL_2'] } } }),
      this.prismaSystem.signalLog.count(),
      this.prismaSystem.signalFeature.count(),
    ]);

    const outcomeBreakdown = await this.prismaSystem.signalLog.groupBy({
      by: ['outcome'],
      _count: true,
    });

    const cronStatus = this.getCronStatus();

    return {
      pipeline: {
        assets,
        strategies,
        signals24h,
        signals7d,
        openPositions: positions,
        signalLogs,
        features,
      },
      outcomes: outcomeBreakdown.reduce((acc, o) => {
        acc[o.outcome] = o._count;
        return acc;
      }, {} as Record<string, number>),
      crons: cronStatus,
      timestamp: new Date().toISOString(),
    };
  }
}
