import { Controller, Post, Get, Body, Param, UseGuards, Request } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { BacktestService } from './backtest.service';
import { RunBacktestDto } from './dto/run-backtest.dto';
import { MarketBacktestDto } from './dto/market-backtest.dto';

@Controller('backtest')
@UseGuards(JwtAuthGuard)
export class BacktestController {
  constructor(
    private backtestService: BacktestService,
    @InjectQueue('backtest') private backtestQueue: Queue,
  ) {}

  @Post('run')
  run(
    @Request() req: any,
    @Body() dto: RunBacktestDto,
  ) {
    return this.backtestService.run(req.user.id, dto);
  }

  @Post('multi')
  runMulti(
    @Request() req: any,
    @Body() dtos: RunBacktestDto[],
  ) {
    return this.backtestService.runMulti(req.user.id, dtos);
  }

  @Post('advanced-metrics')
  advancedMetrics(
    @Request() req: any,
    @Body() body: any,
  ) {
    return this.backtestService.advancedMetrics(body);
  }

  @Post('pattern-stats')
  patternStats(
    @Request() req: any,
    @Body() body: any,
  ) {
    return this.backtestService.patternStats(body);
  }

  @Post('markers')
  markers(
    @Request() req: any,
    @Body() dto: RunBacktestDto,
  ) {
    return this.backtestService.markers(req.user.id, dto);
  }

  @Post('market/:name')
  market(
    @Request() req: any,
    @Param('name') name: string,
    @Body() dto: MarketBacktestDto,
  ) {
    return this.backtestService.market(req.user.id, name, dto);
  }

  @Post('run-async')
  async runAsync(
    @Request() req: any,
    @Body() dto: RunBacktestDto,
  ) {
    const job = await this.backtestQueue.add('run', {
      userId: req.user.id,
      dto,
    });
    return { jobId: job.id };
  }

  @Get('jobs/:id')
  async getJob(@Request() req: any, @Param('id') id: string) {
    const job = await this.backtestQueue.getJob(id);
    // Les ids BullMQ sont séquentiels : sans contrôle de propriétaire, n'importe quel
    // utilisateur lirait les backtests (stratégies, paramètres) des autres. Même réponse
    // pour « inexistant » et « pas à vous » : pas d'oracle d'existence.
    const isAdmin = ['ADMIN', 'SUPER_ADMIN'].includes(req.user?.role);
    if (!job || (!isAdmin && job.data?.userId !== req.user?.id)) {
      return { status: 'not_found' };
    }
    const state = await job.getState();
    return {
      jobId: id,
      state,
      progress: job.progress,
      result: job.returnvalue,
      failedReason: job.failedReason,
    };
  }
}
