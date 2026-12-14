import { Controller, Get, Patch, Body, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { SystemHealthService } from '../system-health/system-health.service';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';
import { exec } from 'child_process';
import { promisify } from 'util';
import { CronConfigService } from './cron-config.service';
import { MaintenanceService } from './maintenance.service';
import { Mt5ReadService } from './mt5-read.service';
import { AutopilotReadService } from './autopilot-read.service';

const execAsync = promisify(exec);

@Controller('admin/ops')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
export class AdminOpsController {
  constructor(
    private prisma: PrismaService,
    private healthService: SystemHealthService,
    private config: ConfigService,
    private cronConfig: CronConfigService,
    private maintenanceService: MaintenanceService,
    private mt5ReadService: Mt5ReadService,
    private autopilotReadService: AutopilotReadService,
  ) {}

  @Get('autopilot')
  async autopilot() {
    return this.autopilotReadService.snapshot();
  }

  @Get('health')
  async health() {
    return this.healthService.getCronStatus();
  }

  @Get('mt5')
  async mt5() {
    return this.mt5ReadService.snapshot();
  }

  @Get('mt5/activity')
  async mt5Activity() {
    return this.mt5ReadService.activity();
  }

  @Get('db-stats')
  async dbStats() {
    const [
      users, assets, strategies, signals, positions,
      signalLogs, features, portfolios,
    ] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.asset.count(),
      this.prisma.strategy.count(),
      this.prisma.signal.count(),
      this.prisma.position.count(),
      this.prisma.signalLog.count(),
      this.prisma.signalFeature.count(),
      this.prisma.portfolio.count(),
    ]);

    return {
      users,
      assets,
      strategies,
      signals,
      positions,
      signalLogs,
      features,
      portfolios,
      timestamp: new Date().toISOString(),
    };
  }

  @Get('signals-24h')
  async signals24h() {
    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const [total, byDirection, byStatus] = await Promise.all([
      this.prisma.signal.count({
        where: { createdAt: { gte: yesterday } },
      }),
      this.prisma.signal.groupBy({
        by: ['signal'],
        where: { createdAt: { gte: yesterday } },
        _count: true,
      }),
      this.prisma.signal.groupBy({
        by: ['status'],
        where: { createdAt: { gte: yesterday } },
        _count: true,
      }),
    ]);

    return {
      total,
      byDirection: byDirection.reduce((acc, r) => {
        acc[r.signal] = r._count;
        return acc;
      }, {} as Record<string, number>),
      byStatus: byStatus.reduce((acc, r) => {
        acc[r.status] = r._count;
        return acc;
      }, {} as Record<string, number>),
    };
  }

  @Get('containers')
  async containers() {
    const mem = process.memoryUsage();
    const apiInfo = {
      name: 'api',
      pid: process.pid,
      uptime: Math.floor(process.uptime()),
      memory: {
        rss: Math.round(mem.rss / 1024 / 1024),
        heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
        external: Math.round(mem.external / 1024 / 1024),
      },
      oomRisk: mem.rss > 400 * 1024 * 1024 ? 'high' : mem.rss > 250 * 1024 * 1024 ? 'medium' : 'low',
    };

    let engineInfo: any = null;
    try {
      const engineUrl = this.config.get<string>('ENGINE_URL', 'http://engine:8000');
      const engineKey = this.config.get<string>('ENGINE_API_KEY', '');
      const { default: axios } = await import('axios');
      const resp = await axios.get(`${engineUrl}/health`, {
        headers: { 'X-Engine-Key': engineKey },
        timeout: 3000,
      });
      engineInfo = resp.data;
    } catch {
      engineInfo = { error: 'unreachable' };
    }

    let dockerStats: any[] = [];
    try {
      const { stdout } = await execAsync(
        'docker stats --no-stream --format "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}" 2>/dev/null | grep -E "trading-os|netdata|nginx|redis|postgres|uptime"',
        { timeout: 5000 },
      );
      dockerStats = stdout.trim().split('\n').filter(Boolean).map(line => {
        const [name, cpuPerc, memUsage, memPerc] = line.split('\t');
        return { name, cpuPerc: cpuPerc?.trim(), memUsage: memUsage?.trim(), memPerc: memPerc?.trim() };
      });
    } catch {
      // docker command not available or no containers
    }

    // Host CPU overview — try /proc/stat first (works on all Linux), fallback to top
    let hostCpu: any = null;
    try {
      const { readFileSync } = await import('fs');
      const stat = readFileSync('/proc/stat', 'utf-8');
      const cpuLine = stat.split('\n')[0];
      // format: cpu  user nice system idle iowait irq softirq
      const parts = cpuLine.split(/\s+/).slice(1).map(Number);
      const total = parts.reduce((a, b) => a + b, 0);
      const idle = parts[3] || 0;
      const user = parts[0] || 0;
      const system = parts[2] || 0;
      if (total > 0) {
        hostCpu = {
          user: ((user / total) * 100).toFixed(1),
          system: ((system / total) * 100).toFixed(1),
          idle: ((idle / total) * 100).toFixed(1),
        };
      }
      // Load average from /proc/loadavg
      try {
        const loadavg = readFileSync('/proc/loadavg', 'utf-8').trim().split(' ');
        hostCpu = { ...hostCpu, load1: loadavg[0], load5: loadavg[1], load15: loadavg[2] };
      } catch {}
    } catch {
      // Fallback to top command
      try {
        const { stdout } = await execAsync('top -bn1 | head -5', { timeout: 3000, shell: '/bin/sh' });
        const lines = stdout.trim().split('\n');
        const busyMatch = lines.find(l => l.includes('CPU:') || l.match(/\d+%\s+usr/));
        if (busyMatch) {
          const m = busyMatch.match(/([\d.]+)%\s+usr.*?([\d.]+)%\s+sys.*?([\d.]+)%\s+idle/);
          if (m) hostCpu = { user: m[1], system: m[2], idle: m[3] };
        }
        if (!hostCpu) {
          const cpuLine = lines.find(l => l.includes('%Cpu(s)') || l.includes('Cpu(s)'));
          if (cpuLine) {
            const match = cpuLine.match(/([\d.]+)\s+us.*?([\d.]+)\s+sy.*?([\d.]+)\s+id/);
            if (match) hostCpu = { user: match[1], system: match[2], idle: match[3] };
          }
        }
        const loadLine = lines.find(l => l.includes('load average') || l.includes('Load average'));
        if (loadLine) {
          const loadMatch = loadLine.match(/load average:\s+([\d.]+),\s+([\d.]+),\s+([\d.]+)/i);
          if (loadMatch) hostCpu = { ...hostCpu, load1: loadMatch[1], load5: loadMatch[2], load15: loadMatch[3] };
        }
      } catch {}
    }

    // Top 5 processes by CPU — use BusyBox-compatible ps
    let topProcesses: any[] = [];
    try {
      let psOut = '';
      try {
        const { stdout } = await execAsync('ps aux --sort=-%cpu | head -n 6', { timeout: 3000 });
        psOut = stdout?.trim() || '';
      } catch {
        psOut = '';
      }
      if (!psOut) {
        // BusyBox: use top output for process list
        try {
          const { stdout } = await execAsync('top -bn1 2>&1 | tail -n +6 | head -5', { timeout: 3000 });
          psOut = stdout?.trim() || '';
        } catch {}
      }
      topProcesses = psOut.split('\n').filter(Boolean).map(line => {
        const parts = line.trim().split(/\s+/);
        // Standard ps: USER PID %CPU %MEM ... COMMAND (parts.slice(10))
        // BusyBox top: PID PPID USER STAT VSZ %VSZ CPU %CPU COMMAND
        if (parts.length >= 4 && parts[0] === 'PID') return null; // header
        if (parts.length >= 8) {
          const isBusyBox = parts[0].match(/^\d+$/) && parts[2].match(/^[a-zA-Z]+$/);
          if (isBusyBox) {
            return { user: parts[2], pid: parts[0], cpu: parts[7] || '0', mem: parts[5] || '0', command: (parts.slice(8).join(' ') || '').substring(0, 80) };
          }
        }
        return { user: parts[0], pid: parts[1], cpu: parts[2], mem: parts[3], command: parts.slice(10).join(' ').substring(0, 80) };
      }).filter(Boolean).slice(0, 5);
    } catch {
      // ps not available
    }

    return { api: apiInfo, engine: engineInfo, containers: dockerStats, hostCpu, topProcesses };
  }

  @Get('learning/macro-phase')
  async macroPhaseLearning() {
    // Win rates par phase de rotation macro — mesure si le couplage
    // dominance/phase (features persistées par signal) améliore les
    // outcomes réels. Vide tant que les nouveaux signaux n'ont pas
    // accumulé d'outcomes résolus.
    const rows = await this.prisma.$queryRawUnsafe<any[]>(`
      SELECT features_json->>'macro_phase' AS phase,
             signal_type::text AS direction,
             outcome::text AS outcome,
             COUNT(*)::int AS n,
             ROUND(AVG(pnl)::numeric, 3) AS avg_pnl
      FROM signal_features
      WHERE outcome IS NOT NULL
      GROUP BY 1, 2, 3
      ORDER BY 1 NULLS LAST, 2, 3
    `);
    const phases: Record<string, any> = {};
    for (const r of rows) {
      const phase = r.phase ?? 'NO_PHASE_DATA';
      const dir = r.direction ?? '?';
      phases[phase] = phases[phase] ?? {};
      const d = phases[phase][dir] = phases[phase][dir] ?? {
        wins: 0, losses: 0, expired: 0, open: 0, total: 0,
        avgPnlSum: 0,
      };
      const isWin = r.outcome === 'WIN_TP1' || r.outcome === 'WIN_TP2';
      const isLoss = r.outcome === 'LOSS_SL';
      if (isWin) d.wins += r.n;
      else if (isLoss) d.losses += r.n;
      else if (r.outcome === 'EXPIRED') d.expired += r.n;
      else d.open += r.n;
      d.total += r.n;
      if (r.avg_pnl != null) d.avgPnlSum += Number(r.avg_pnl) * r.n;
    }
    const resolved = (d: any) => d.wins + d.losses;
    return Object.entries(phases).map(([phase, dirs]) => ({
      phase,
      directions: Object.entries(dirs as Record<string, any>).map(([dir, d]) => ({
        direction: dir,
        ...d,
        avgPnl: resolved(d) > 0 ? Math.round((d.avgPnlSum / resolved(d)) * 1000) / 1000 : null,
        winRate: resolved(d) > 0 ? Math.round((d.wins / resolved(d)) * 1000) / 10 : null,
      })),
    }));
  }

  @Get('pipeline')
  async pipeline() {
    // Vue "pipeline de signaux" — la panne de décembre (0 signal pendant
    // 11 jours, pools HTTP fuités) était invisible faute d'une lecture
    // agrégée : production quotidienne + dernier signal + rejets par jour.
    const since = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const [daily, lastSignal, rejectionsDaily] = await Promise.all([
      this.prisma.$queryRawUnsafe<any[]>(`
        SELECT date_trunc('day', "createdAt") AS day,
               COUNT(*)::int AS signals,
               COUNT(*) FILTER (WHERE signal <> 'NEUTRAL')::int AS actionable,
               MAX(confidence)::int AS max_confidence
        FROM signals WHERE "createdAt" > $1
        GROUP BY 1 ORDER BY 1 DESC
      `, since),
      this.prisma.signal.findFirst({
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, signal: true, confidence: true },
      }),
      this.prisma.$queryRawUnsafe<any[]>(`
        SELECT date_trunc('day', rejected_at) AS day, COUNT(*)::int AS n
        FROM gate_rejections WHERE rejected_at > $1
        GROUP BY 1 ORDER BY 1 DESC
      `, since),
    ]);
    const silenceHours = lastSignal
      ? Math.round((Date.now() - lastSignal.createdAt.getTime()) / 360000) / 10
      : null;
    return {
      windowDays: 14,
      lastSignal,
      silenceHours,
      daily,
      rejectionsDaily,
      // règle d'alerte front : production nulle sur 24h+ alors que le
      // pipeline scanne = anomalie à traiter, pas "marché calme".
      healthy: silenceHours !== null && silenceHours < 24,
    };
  }

  @Get('gate-rejections')
  async gateRejections() {
    // Visibilité du quality gate : les signaux neutralisés deviennent
    // NEUTRAL/conf 0 et ne sont jamais persistés comme signaux — sans
    // cette lecture, gate_rejections s'accumule sans être observable.
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const [byLayer, bySymbol, recent] = await Promise.all([
      this.prisma.$queryRawUnsafe<any[]>(`
        SELECT layer, COUNT(*)::int AS n, COUNT(DISTINCT symbol)::int AS symbols,
               date_trunc('day', rejected_at) AS day
        FROM gate_rejections WHERE rejected_at > $1
        GROUP BY 1, 3 ORDER BY 3 DESC, 2 DESC
      `, since),
      this.prisma.$queryRawUnsafe<any[]>(`
        SELECT symbol, layer, COUNT(*)::int AS n
        FROM gate_rejections WHERE rejected_at > $1
        GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20
      `, since),
      this.prisma.$queryRawUnsafe<any[]>(`
        SELECT symbol, timeframe, direction, layer, reason, strategy_name,
               entry_price, quality_score, metadata->>'price_source' AS price_source,
               rejected_at
        FROM gate_rejections WHERE rejected_at > $1
        ORDER BY rejected_at DESC LIMIT 50
      `, since),
    ]);
    return { windowDays: 7, byLayer, topSymbolLayers: bySymbol, recent };
  }

  @Get('crons')
  async getCrons() {
    return this.cronConfig.getAll();
  }

  @Patch('crons')
  async updateCron(@Body() body: { name: string; enabled: boolean }) {
    await this.cronConfig.setEnabled(body.name, body.enabled);
    return { name: body.name, enabled: body.enabled };
  }

  @Get('maintenance')
  async getMaintenanceMode() {
    return { enabled: await this.maintenanceService.isMaintenanceMode() };
  }

  @Patch('maintenance')
  async setMaintenanceMode(@Body() body: { enabled: boolean }) {
    await this.maintenanceService.setMaintenanceMode(body.enabled);
    return { enabled: body.enabled };
  }

  @Get('registration')
  async getRegistrationEnabled() {
    return { enabled: await this.maintenanceService.isRegistrationEnabled() };
  }

  @Patch('registration')
  async setRegistrationEnabled(@Body() body: { enabled: boolean }) {
    await this.maintenanceService.setRegistrationEnabled(body.enabled);
    return { enabled: body.enabled };
  }

  @Get('auto-trader')
  async getAutoTrader() {
    return { enabled: await this.maintenanceService.isAutoTraderEnabled() };
  }

  @Patch('auto-trader')
  async setAutoTrader(@Body() body: { enabled: boolean }) {
    await this.maintenanceService.setAutoTraderEnabled(body.enabled);
    return { enabled: body.enabled };
  }
}
