import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { SignalsController } from './signals.controller';
import { SignalsService } from './signals.service';
import { SignalOutcomeService } from './signal-outcome.service';
import { SignalExecutionService } from './signal-execution.service';
import { SignalTrackerService } from './signal-tracker.service';
import { AutoTraderService } from './auto-trader.service';
import { SignalTrackerScheduler } from './signal-tracker.scheduler';
import { EngineCandleRepository } from './engine-candle.repository';
import { LocalCandleRepository } from './local-candle.repository';
import { BinanceCandleRepository } from './binance-candle.repository';
import { YahooCandleRepository } from './yahoo-candle.repository';
import { TwelveDataCandleRepository } from './twelvedata-candle.repository';
import { AlphaVantageCandleRepository } from './alphavantage-candle.repository';
import { DerivCandleRepository } from './deriv-candle.repository';
import { HybridCandleRepository } from './hybrid-candle.repository';
import { MaintenanceService } from '../admin/maintenance.service';
import { FeatureFlagsService } from '../common/services/feature-flags.service';
import { SignalStatsService } from './signal-stats.service';
import { SignalPersistenceService } from './signal-persistence.service';
import { SignalPredictorService } from './signal-predictor.service';
import { PatternPredictorService } from './pattern-predictor.service';
import { FeatureStoreService } from './feature-store.service';
import { RegimeClassifierService } from './regime-classifier.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { MarketDataModule } from '../market-data/market-data.module';
import { BillingModule } from '../billing/billing.module';
import { EngineHttpModule } from '../engine/engine-http.module';
import { SystemHealthModule } from '../system-health/system-health.module';
import { ExpectedMoveModule } from '../expected-move/expected-move.module';
import { AuthModule } from '../auth/auth.module';
import { PrismaModule } from '../prisma/prisma.module';
import { CronConfigModule } from '../admin/cron-config.module';
import { Mt5Connector } from '../execution/mt5.connector';

@Module({
  imports: [HttpModule, AuthModule, EngineHttpModule, NotificationsModule, MarketDataModule, BillingModule, SystemHealthModule, ExpectedMoveModule, PrismaModule, CronConfigModule],
  controllers: [SignalsController],
  providers: [
    SignalsService,
    SignalOutcomeService,
    SignalExecutionService,
    SignalTrackerService,
    SignalTrackerScheduler,
    SignalStatsService,
    SignalPersistenceService,
    LocalCandleRepository,
    EngineCandleRepository,
    BinanceCandleRepository,
    YahooCandleRepository,
    TwelveDataCandleRepository,
    AlphaVantageCandleRepository,
    DerivCandleRepository,
    { provide: 'CandleRepository', useClass: HybridCandleRepository },
    SignalPredictorService,
    PatternPredictorService,
    FeatureStoreService,
    RegimeClassifierService,
    MaintenanceService,
    FeatureFlagsService,
    AutoTraderService,
    Mt5Connector,
  ],
  exports: [SignalsService, SignalOutcomeService, SignalExecutionService, SignalPredictorService, PatternPredictorService, FeatureStoreService, RegimeClassifierService],
})
export class SignalsModule {}
