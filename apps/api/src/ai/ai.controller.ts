import { Controller, Post, Get, Body, Param, Query, Request, UseGuards, HttpException, HttpStatus } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { UserRole } from '@prisma/client';
import { RolesGuard } from '../common/guards/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { AiService } from './ai.service';
import { LlmQuotaService } from './llm-quota.service';
import { PrismaService } from '../prisma/prisma.service';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';

const TF_TO_BINANCE_INTERVAL: Record<string, string> = {
  '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h', '1d': '1d',
};
const SYM_TO_BINANCE: Record<string, string> = {
  'BTC/USDT': 'BTCUSDT', 'ETH/USDT': 'ETHUSDT', 'SOL/USDT': 'SOLUSDT',
  'BNB/USDT': 'BNBUSDT', 'AVAX/USDT': 'AVAXUSDT', 'ADA/USDT': 'ADAUSDT',
  'XRP/USDT': 'XRPUSDT', 'LINK/USDT': 'LINKUSDT', 'DOT/USDT': 'DOTUSDT',
};

@Controller('ai')
@UseGuards(JwtAuthGuard)
export class AiController {
  constructor(
    private ai: AiService,
    private prisma: PrismaService,
    private http: HttpService,
    private quota: LlmQuotaService,
  ) {}

  private async consumeQuota(req: any) {
    const q = await this.quota.checkAndConsume(req.user.id, req.user.role);
    if (!q.allowed) {
      throw new HttpException(
        {
          code: 'LLM_QUOTA_EXCEEDED',
          message: `Quota quotidien IA atteint (${q.limit} messages). Réessaie demain.`,
          limit: q.limit,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return q;
  }

  @Get('health')
  health() {
    return this.ai.health();
  }

  @Post('explain/signal/:signalId')
  async explainSignal(@Request() req: any, @Param('signalId') signalId: string) {
    await this.consumeQuota(req);
    const signal = await this.prisma.signal.findUnique({
      where: { id: signalId },
      include: { asset: true },
    });
    if (!signal) return { error: 'Signal not found' };

    const meta = (signal.metadata as any) ?? {};
    const payload = {
      symbol:       signal.asset.symbol,
      timeframe:    signal.timeframe,
      signal:       signal.signal,
      confidence:   parseFloat(signal.confidence.toString()),
      entry_price:  signal.entryPrice  ? parseFloat(signal.entryPrice.toString())  : null,
      stop_loss:    signal.stopLoss    ? parseFloat(signal.stopLoss.toString())    : null,
      take_profit_1: signal.takeProfit1 ? parseFloat(signal.takeProfit1.toString()) : null,
      take_profit_2: signal.takeProfit2 ? parseFloat(signal.takeProfit2.toString()) : null,
      risk_reward:  signal.riskReward ?? null,
      explanation:  signal.explanation ?? '',
      indicators:   (signal.indicators as any) ?? {},
      price_action: meta.price_action     ?? null,
      sr_zones:     meta.sr_zones         ?? null,
      patterns:     meta.patterns         ?? null,
      regime:       meta.regime           ?? null,
      smc:          meta.smc              ?? null,
      news_sentiment:    meta.news_sentiment    ?? null,
      scraper_sentiment: meta.scraper_sentiment ?? null,
      sentiment_pending: meta.sentiment_pending ?? false,
      language:     'fr',
      user_id:      req.user.id,
    };

    return this.ai.explainSignal(payload);
  }

  @Post('explain')
  async explainRaw(@Request() req: any, @Body() body: any) {
    await this.consumeQuota(req);
    return this.ai.explainSignal({ ...body, language: body.language ?? 'fr', user_id: req.user.id });
  }

  @Post('weekly-report')
  async weeklyReport(@Request() req: any, @Body() body: any) {
    await this.consumeQuota(req);
    return this.ai.weeklyReport({ ...body, user_id: req.user.id });
  }

  @Post('chat')
  async chat(@Request() req: any, @Body() body: any) {
    const q = await this.consumeQuota(req);
    // user_id injecté serveur-side — écrase toute valeur client (anti-spoofing)
    const res = await this.ai.chat({ ...body, user_id: req.user.id });
    return { ...res, quota: { remaining: q.remaining, limit: q.limit } };
  }

  @Get('quota')
  getQuota(@Request() req: any) {
    return this.quota.getUsage(req.user.id, req.user.role);
  }

  @Get('daily-pulse')
  dailyPulse(@Query('refresh') refresh?: string) {
    return this.ai.getDailyPulse(refresh === 'true');
  }

  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @Post('ml/train-xgboost')
  trainXgboost(@Body() body: { market?: string; timeframe?: string; limit?: number }) {
    return this.ai.trainXgboost(body.market, body.timeframe, body.limit ?? 2000);
  }

  @Get('ml/xgboost-status')
  xgboostStatus() {
    return this.ai.xgboostStatus();
  }

  @Post('ml/xgboost-predict')
  xgboostPredict(@Body() body: { features: any }) {
    return this.ai.xgboostPredict(body.features);
  }

  @Post('ml/finbert-sentiment')
  finbertSentiment(@Body() body: { text: string; texts?: string[] }) {
    return this.ai.finbertSentiment(body.text, body.texts);
  }

  @Post('ml/token-grade')
  tokenGrade(@Body() body: any) {
    return this.ai.tokenGrade(body);
  }

  @Get('social/youtube')
  youtubeSentiment(@Query('category') category = 'crypto', @Query('refresh') refresh?: string) {
    return this.ai.youtubeSentiment(category, refresh === 'true');
  }

  @Get('social/reddit')
  redditSentiment(@Query('category') category = 'crypto', @Query('min_score') minScore?: string, @Query('refresh') refresh?: string) {
    return this.ai.redditSentiment(category, minScore ? parseInt(minScore, 10) : 10, refresh === 'true');
  }

  @Get('social/aggregate')
  aggregateSocialSentiment(@Query('category') category = 'crypto', @Query('refresh') refresh?: string) {
    return this.ai.aggregateSocialSentiment(category, refresh === 'true');
  }

  @Post('ml/rebalance')
  rebalance(@Body() body: { positions: any[]; profile: string; total_capital?: number; portfolio_risk?: any }) {
    return this.ai.rebalance(body.positions, body.profile, body.total_capital, body.portfolio_risk);
  }

  @Get('ml/hidden-gems')
  hiddenGems(
    @Query('min_liquidity') minLiquidity?: string,
    @Query('min_volume') minVolume?: string,
    @Query('max_volume') maxVolume?: string,
    @Query('limit') limit?: string,
    @Query('refresh') refresh?: string,
  ) {
    return this.ai.hiddenGems(
      minLiquidity ? parseFloat(minLiquidity) : 50_000,
      minVolume ? parseFloat(minVolume) : 150_000,
      maxVolume ? parseFloat(maxVolume) : 800_000,
      limit ? parseInt(limit, 10) : 50,
      refresh === 'true',
    );
  }

  @Get('ml/gem-paper/stats')
  gemPaperStats() {
    return this.ai.gemPaperStats();
  }

  @Post('ml/ai-defense')
  aiDefense(@Body() body: any) {
    return this.ai.aiDefense(body);
  }

  @Get('social/x')
  xSentiment(@Query('category') category = 'crypto', @Query('symbol') symbol?: string, @Query('refresh') refresh?: string) {
    return this.ai.xSentiment(category, symbol, refresh === 'true');
  }

  @Get('social/x/status')
  xApiStatus() {
    return this.ai.xApiStatus();
  }

  @Get('alpha/pre-listing/discover')
  preListingDiscover(
    @Query('min_score') minScore?: string,
    @Query('limit') limit?: string,
    @Query('refresh') refresh?: string,
  ) {
    return this.ai.preListingDiscover(
      minScore ? parseInt(minScore, 10) : 40,
      limit ? parseInt(limit, 10) : 15,
      refresh === 'true',
    );
  }

  @Get('alpha/pre-listing/analyze/:symbol')
  preListingAnalyze(@Param('symbol') symbol: string) {
    return this.ai.preListingAnalyze(symbol);
  }

  @Get('onchain/pre-listing/signals/:symbol')
  preListingSignals(
    @Param('symbol') symbol: string,
    @Query('chain') chain = 'ethereum',
    @Query('refresh') refresh?: string,
  ) {
    return this.ai.preListingSignals(symbol, chain, refresh === 'true');
  }

  @Post('backtest/scientific-report')
  scientificReport(@Body() body: any) {
    return this.ai.scientificReport(body);
  }

  @Post('backtest/monte-carlo')
  monteCarlo(@Body() body: any) {
    return this.ai.monteCarlo(body);
  }

  @Post('backtest/walk-forward')
  walkForward(@Body() body: any) {
    return this.ai.walkForward(body);
  }

  @Post('backtest/overfitting-check')
  overfittingCheck(@Body() body: { in_sample: any; out_sample: any }) {
    return this.ai.overfittingCheck(body.in_sample, body.out_sample);
  }

  @Post('ml/predict-shadow')
  shadowPredict(@Body() body: { features: any }) {
    return this.ai.shadowPredict(body.features);
  }

  @Get('ml/shadow-stats')
  shadowStats() {
    return this.ai.shadowStats();
  }

  @Post('ml/shadow-reset')
  shadowReset() {
    return this.ai.shadowReset();
  }

  @Post('review/position/:positionId')
  async reviewPosition(@Request() req: any, @Param('positionId') positionId: string) {
    await this.consumeQuota(req);
    const position = await this.prisma.position.findUnique({
      where: { id: positionId },
      include: { asset: true, portfolio: { include: { user: { select: { id: true } } } } },
    });
    if (!position) return { error: 'Position not found' };
    if (position.portfolio.user.id !== req.user.id) return { error: 'Unauthorized' };

    const symbol   = position.asset.symbol;
    const binSym   = SYM_TO_BINANCE[symbol];
    const entry    = parseFloat(position.entryPrice.toString());
    const exit     = position.exitPrice ? parseFloat(position.exitPrice.toString()) : null;
    const qty      = parseFloat(position.quantity.toString());
    const pnl      = position.pnl ? parseFloat(position.pnl.toString()) : null;
    const pnlPct   = position.pnlPercent ? parseFloat(position.pnlPercent.toString()) : null;

    // Récupérer le signal lié si disponible
    let signalContext: any = null;
    if (position.signalId) {
      const sig = await this.prisma.signal.findUnique({
        where: { id: position.signalId },
        include: { asset: true, strategy: true },
      });
      if (sig) {
        const meta = (sig.metadata as any) ?? {};
        signalContext = {
          signal_type:       sig.signal,
          confidence:        parseFloat(sig.confidence.toString()),
          timeframe:         sig.timeframe,
          explanation:       sig.explanation ?? '',
          indicators:        (sig.indicators as any) ?? {},
          strategy:          sig.strategy?.name ?? null,
          regime:            meta.regime           ?? null,
          price_action:      meta.price_action     ?? null,
          sr_zones:          meta.sr_zones         ?? null,
          patterns:          meta.patterns         ?? null,
          smc:               meta.smc              ?? null,
          news_sentiment:    meta.news_sentiment   ?? null,
          scraper_sentiment: meta.scraper_sentiment ?? null,
          signal_created_at: sig.createdAt,
        };
      }
    }

    // Déduire le timeframe du signal ou fallback 1h
    const tf       = signalContext?.timeframe ?? '1h';
    const interval = TF_TO_BINANCE_INTERVAL[tf] ?? '1h';
    const TF_MS: Record<string, number> = {
      '1m': 60_000, '5m': 300_000, '15m': 900_000,
      '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000,
    };
    const tfMs = TF_MS[interval] ?? 3_600_000;

    let candles_before: any[] = [];
    let candles_during: any[] = [];

    if (binSym) {
      try {
        const openTs   = new Date(position.openedAt).getTime();
        const closeTs  = position.closedAt ? new Date(position.closedAt).getTime() : Date.now();
        // 5 bougies avant l'entrée (contexte pré-trade)
        const beforeStart = openTs - 5 * tfMs;
        const urlBefore = `https://api.binance.com/api/v3/klines?symbol=${binSym}&interval=${interval}&startTime=${beforeStart}&endTime=${openTs}&limit=5`;
        // Bougies pendant le trade (de l'entrée jusqu'à la clôture, max 30)
        const urlDuring = `https://api.binance.com/api/v3/klines?symbol=${binSym}&interval=${interval}&startTime=${openTs}&endTime=${closeTs + tfMs}&limit=30`;

        const [resBefore, resDuring] = await Promise.all([
          firstValueFrom(this.http.get<any[][]>(urlBefore)),
          firstValueFrom(this.http.get<any[][]>(urlDuring)),
        ]);

        const mapCandle = (k: any[]) => ({
          t:   new Date(k[0]).toISOString(),
          o:   parseFloat(k[1]),
          h:   parseFloat(k[2]),
          l:   parseFloat(k[3]),
          c:   parseFloat(k[4]),
          vol: parseFloat(k[5]),
        });
        candles_before = (resBefore.data as any[][]).map(mapCandle);
        candles_during = (resDuring.data as any[][]).map(mapCandle);
      } catch { /* actif non Binance */ }
    }

    // Calculs financiers
    const sl         = position.stopLoss   ? parseFloat(position.stopLoss.toString())   : null;
    const tp         = position.takeProfit ? parseFloat(position.takeProfit.toString()) : null;
    const cost       = parseFloat((entry * qty).toFixed(2));                          // argent immobilisé
    const maxGain    = tp   ? parseFloat((Math.abs(tp - entry)   * qty).toFixed(2)) : null; // gain si TP touché
    const maxLoss    = sl   ? parseFloat((Math.abs(entry - sl)   * qty).toFixed(2)) : null; // perte si SL touché
    const capital    = parseFloat(position.portfolio.currentCapital.toString());
    const roiIfTp    = tp && cost > 0 ? parseFloat(((maxGain! / cost) * 100).toFixed(2)) : null;
    const roiIfSl    = sl && cost > 0 ? parseFloat(((maxLoss! / cost) * 100).toFixed(2)) : null;
    const riskReward = sl && tp ? parseFloat((Math.abs(tp - entry) / Math.abs(entry - sl)).toFixed(2)) : null;
    const capitalPct = cost > 0 && capital > 0 ? parseFloat(((cost / capital) * 100).toFixed(2)) : null;

    const payload = {
      symbol,
      timeframe:       tf,
      direction:       position.direction,
      status:          position.status,
      entry_price:     entry,
      exit_price:      exit,
      stop_loss:       sl,
      take_profit:     tp,
      quantity:        qty,
      cost,
      max_gain:        maxGain,
      max_loss:        maxLoss,
      roi_if_tp:       roiIfTp,
      roi_if_sl:       roiIfSl,
      risk_reward:     riskReward,
      capital_at_open: capital,
      capital_pct:     capitalPct,
      pnl,
      pnl_pct:         pnlPct,
      opened_at:       position.openedAt,
      closed_at:       position.closedAt ?? null,
      signal_context:  signalContext,
      candles_before,
      candles_during,
      language:        'fr',
      user_id:         req.user.id,
    };

    return this.ai.reviewPosition(payload);
  }

  // ── Phase D: Market Memory + Feedback Loop + Multi-Agent ──

  @Post('memory/store')
  memoryStore(@Body() body: any) {
    return this.ai.memoryStore(body);
  }

  @Post('memory/resolve')
  memoryResolve(@Body() body: any) {
    return this.ai.memoryResolve(body);
  }

  @Post('memory/recall')
  memoryRecall(@Body() body: any) {
    return this.ai.memoryRecall(body);
  }

  @Post('memory/stats')
  memoryStats(@Body() body: any) {
    return this.ai.memoryStats(body);
  }

  @Get('memory/summary')
  memorySummary() {
    return this.ai.memorySummary();
  }

  @Post('memory/init-db')
  memoryInitDb() {
    return this.ai.memoryInitDb();
  }

  @Post('feedback/register')
  feedbackRegister(@Body() body: any) {
    return this.ai.feedbackRegister(body);
  }

  @Post('feedback/tick')
  feedbackTick(@Body() body: { live_prices: any }) {
    return this.ai.feedbackTick(body.live_prices);
  }

  @Get('feedback/stats')
  feedbackStats() {
    return this.ai.feedbackStats();
  }

  @Post('agents/analyze')
  agentsAnalyze(@Body() body: any) {
    return this.ai.agentsAnalyze(body);
  }

  @Get('agents/status')
  agentsStatus() {
    return this.ai.agentsStatus();
  }

  @Post('agents/performance')
  agentsPerformance(@Body() body: any) {
    return this.ai.agentsPerformance(body);
  }

  // ─── Copilot : conversations persistées (scope utilisateur via RLS) ───

  @Get('copilot/conversations')
  listCopilotConversations() {
    return this.prisma.copilotConversation.findMany({
      orderBy: { updatedAt: 'desc' },
      take: 50,
      select: { id: true, title: true, updatedAt: true },
    });
  }

  @Get('copilot/conversations/:id')
  async getCopilotConversation(@Param('id') id: string) {
    const conv = await this.prisma.copilotConversation.findUnique({
      where: { id },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
          select: { role: true, content: true, createdAt: true },
        },
      },
    });
    if (!conv) {
      throw new HttpException('conversation introuvable', HttpStatus.NOT_FOUND);
    }
    return conv;
  }

  @Post('copilot/conversations')
  createCopilotConversation(@Request() req: any, @Body() body: any) {
    const title = typeof body?.title === 'string' ? body.title.slice(0, 80) : null;
    return this.prisma.copilotConversation.create({
      data: { userId: req.user.id, title },
    });
  }

  @Post('copilot/conversations/:id/messages')
  async appendCopilotMessages(@Param('id') id: string, @Body() body: any) {
    const raw = Array.isArray(body?.messages) ? body.messages.slice(0, 10) : [];
    const messages = raw
      .filter((m: any) => (m?.role === 'user' || m?.role === 'assistant')
        && typeof m?.content === 'string' && m.content.length > 0)
      .map((m: any) => ({ conversationId: id, role: m.role, content: m.content.slice(0, 8000) }));
    if (!messages.length) {
      throw new HttpException('messages requis', HttpStatus.BAD_REQUEST);
    }
    const conv = await this.prisma.copilotConversation.findUnique({ where: { id } });
    if (!conv) {
      throw new HttpException('conversation introuvable', HttpStatus.NOT_FOUND);
    }
    await this.prisma.copilotMessage.createMany({ data: messages });
    // Titre auto sur le premier message utilisateur ; bump updatedAt pour le tri.
    const update: any = { updatedAt: new Date() };
    if (!conv.title && messages[0]?.role === 'user') {
      update.title = messages[0].content.slice(0, 80);
    }
    await this.prisma.copilotConversation.update({ where: { id }, data: update });
    return { ok: true, count: messages.length };
  }
}
