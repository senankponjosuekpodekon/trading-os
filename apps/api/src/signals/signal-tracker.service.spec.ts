import { Test, TestingModule } from '@nestjs/testing';
import { SignalTrackerService } from './signal-tracker.service';
import { SignalExecutionService } from './signal-execution.service';
import { CandleRepository } from './candle.repository';
import { PrismaService, PrismaSystemService } from '../prisma/prisma.service';
import { Mt5Connector } from '../execution/mt5.connector';
import { FeatureStoreService } from './feature-store.service';
import { AutoTraderService } from './auto-trader.service';
import { EngineHttpService } from '../engine/engine-http.service';
import { SignalExecutionEventType, SignalExecutionStatus } from '@prisma/client';

describe('SignalTrackerService', () => {
  let service: SignalTrackerService;
  let prisma: PrismaService;
  let candleRepo: CandleRepository;

  const mockPrisma = {
    signal: {
      findMany: jest.fn(),
      findUniqueOrThrow: jest.fn(),
      update: jest.fn(),
    },
    signalExecutionEvent: {
      create: jest.fn(),
      createMany: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    $transaction: jest.fn((callback) => callback(mockPrisma)),
  };

  const mockCandleRepo = {
    getSince: jest.fn(),
    getLowerTimeframeWindow: jest.fn(),
  };

  const mockExecutionService = {
    logEvent: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SignalTrackerService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: 'CandleRepository', useValue: mockCandleRepo },
        { provide: SignalExecutionService, useValue: mockExecutionService },
        { provide: FeatureStoreService, useValue: { attachOutcome: jest.fn() } },
        { provide: AutoTraderService, useValue: { processPendingEvents: jest.fn() } },
        { provide: EngineHttpService, useValue: { post: jest.fn().mockResolvedValue({}) } },
        { provide: PrismaSystemService, useValue: { position: { findFirst: jest.fn().mockResolvedValue(null) } } },
        { provide: Mt5Connector, useValue: { modifyStops: jest.fn() } },
      ],
    }).compile();

    service = module.get<SignalTrackerService>(SignalTrackerService);
    prisma = module.get<PrismaService>(PrismaService);
    candleRepo = module.get<CandleRepository>('CandleRepository');
    // Lock distribué : jamais de vrai Redis en test — sinon le résultat
    // dépend de l'état du lock en prod (même instance Redis sur le VPS).
    jest.spyOn(service as any, '_acquireLock').mockResolvedValue(true);
    jest.spyOn(service as any, '_releaseLock').mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it.each([false, true])('keeps signal activity consistent with a closing event=%s', async closed => {
    const events = [{ type: 'ENTRY_HIT', price: 100, sizePct: 100, candleTime: new Date(1000) }];
    if (closed) events.push({ type: 'SL_HIT', price: 90, sizePct: 100, candleTime: new Date(2000) });
    mockPrisma.signal.findUniqueOrThrow.mockResolvedValue({ executionEvents: events });
    await (service as any).recalculateOutcome('s1', 'LONG', 90, [{ high: 105, low: 90 }]);
    expect(mockPrisma.signal.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        executionStatus: closed ? 'CLOSED_LOSS' : 'ACTIVE',
        status: closed ? 'CLOSED' : 'ACTIVE',
        isActive: !closed,
      }),
    }));
  });

  describe('processActiveSignals', () => {
    it('should process PENDING and ACTIVE signals', async () => {
      const signals = [{ id: '1' }, { id: '2' }];
      mockPrisma.signal.findMany.mockResolvedValue(signals);
      mockPrisma.signal.findUniqueOrThrow.mockResolvedValue({
        id: '1',
        signal: 'BUY',
        entryPrice: 100,
        stopLoss: 90,
        takeProfit1: 110,
        executionStatus: 'PENDING',
        lastProcessedCandle: null,
        asset: { symbol: 'BTC/USDT' },
        timeframe: '1h',
        createdAt: new Date(),
        executionEvents: [],
      });
      mockCandleRepo.getSince.mockResolvedValue([]);

      await service.processActiveSignals();

      expect(mockPrisma.signal.findMany).toHaveBeenCalledWith({
        where: { executionStatus: { in: ['PENDING', 'ACTIVE'] } },
        select: { id: true },
        take: 200,
        orderBy: { createdAt: 'asc' },
      });
    });
  });

  describe('processSignal', () => {
    it('should detect ENTRY_HIT when candle touches entry', async () => {
      const signal = {
        id: '1',
        signal: 'BUY',
        entryPrice: 100,
        stopLoss: 90,
        takeProfit1: 110,
        executionStatus: 'PENDING',
        lastProcessedCandle: null,
        asset: { symbol: 'BTC/USDT' },
        timeframe: '1h',
        createdAt: new Date('2024-01-01'),
        executionEvents: [],
      };

      mockPrisma.signal.findUniqueOrThrow.mockResolvedValue(signal);
      mockCandleRepo.getSince.mockResolvedValue([
        { openTime: new Date('2024-01-01').getTime(), open: 95, high: 105, low: 95, close: 100 },
      ]);

      await service.processSignal('1');

      expect(mockPrisma.signalExecutionEvent.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([expect.objectContaining({
            signalId: '1',
            type: 'ENTRY_HIT',
            price: 100,
          })]),
        })
      );
    });

    it('should detect SL_HIT when candle touches stop loss', async () => {
      const signal = {
        id: '1',
        signal: 'BUY',
        entryPrice: 100,
        stopLoss: 90,
        takeProfit1: 110,
        executionStatus: 'ACTIVE',
        lastProcessedCandle: new Date('2024-01-01'),
        currentStopLoss: 90,
        asset: { symbol: 'BTC/USDT' },
        timeframe: '1h',
        createdAt: new Date('2024-01-01'),
        executionEvents: [{ type: 'ENTRY_HIT' }],
      };

      mockPrisma.signal.findUniqueOrThrow.mockResolvedValue(signal);
      mockCandleRepo.getSince.mockResolvedValue([
        { openTime: new Date('2024-01-02').getTime(), open: 95, high: 100, low: 85, close: 90 },
      ]);

      await service.processSignal('1');

      expect(mockPrisma.signalExecutionEvent.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([expect.objectContaining({
            signalId: '1',
            type: 'SL_HIT',
            price: 90,
          })]),
        })
      );
    });

    it('should detect TP1_HIT when candle touches take profit', async () => {
      const signal = {
        id: '1',
        signal: 'BUY',
        entryPrice: 100,
        stopLoss: 90,
        takeProfit1: 110,
        executionStatus: 'ACTIVE',
        lastProcessedCandle: new Date('2024-01-01'),
        currentStopLoss: 90,
        asset: { symbol: 'BTC/USDT' },
        timeframe: '1h',
        createdAt: new Date('2024-01-01'),
        executionEvents: [{ type: 'ENTRY_HIT' }],
      };

      mockPrisma.signal.findUniqueOrThrow.mockResolvedValue(signal);
      mockCandleRepo.getSince.mockResolvedValue([
        { openTime: new Date('2024-01-02').getTime(), open: 105, high: 115, low: 105, close: 110 },
      ]);

      await service.processSignal('1');

      expect(mockPrisma.signalExecutionEvent.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([expect.objectContaining({
            signalId: '1',
            type: 'TP1_HIT',
            price: 110,
          })]),
        })
      );
    });

    it('should handle SL and TP in same candle with CONSERVATIVE_SL_FIRST', async () => {
      const signal = {
        id: '1',
        signal: 'BUY',
        entryPrice: 100,
        stopLoss: 90,
        takeProfit1: 110,
        executionStatus: 'ACTIVE',
        lastProcessedCandle: new Date('2024-01-01'),
        currentStopLoss: 90,
        asset: { symbol: 'BTC/USDT' },
        timeframe: '1h',
        createdAt: new Date('2024-01-01'),
        executionEvents: [{ type: 'ENTRY_HIT' }],
      };

      mockPrisma.signal.findUniqueOrThrow.mockResolvedValue(signal);
      mockCandleRepo.getSince.mockResolvedValue([
        { openTime: new Date('2024-01-02').getTime(), open: 95, high: 115, low: 85, close: 100 },
      ]);

      await service.processSignal('1');

      expect(mockPrisma.signalExecutionEvent.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([expect.objectContaining({
            signalId: '1',
            type: 'SL_HIT',
            resolvedBy: 'CONSERVATIVE_SL_FIRST',
          })]),
        })
      );
    });

    it('should expire signal if expiresAt is passed', async () => {
      const signal = {
        id: '1',
        signal: 'BUY',
        entryPrice: 100,
        stopLoss: 90,
        takeProfit1: 110,
        executionStatus: 'PENDING',
        lastProcessedCandle: null,
        asset: { symbol: 'BTC/USDT' },
        timeframe: '1h',
        createdAt: new Date('2024-01-01'),
        expiresAt: new Date('2024-01-01'), // déjà expiré
        executionEvents: [],
      };

      mockPrisma.signal.findUniqueOrThrow.mockResolvedValue(signal);
      // Close à 108 → le prix a cassé hors de la bande entrée±0.75×stop
      // (|108-100| = 8 > 7.5) : la thèse n'est plus en formation → EXPIRED.
      mockCandleRepo.getSince.mockResolvedValue([
        { openTime: new Date('2024-01-02').getTime(), open: 103, high: 110, low: 102, close: 108 },
      ]);

      await service.processSignal('1');

      expect(mockPrisma.signalExecutionEvent.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([expect.objectContaining({
            signalId: '1',
            type: 'EXPIRED',
          })]),
        })
      );
    });

    it('should keep a pending signal valid past expiresAt while the thesis forms', async () => {
      const signal = {
        id: '1',
        signal: 'BUY',
        entryPrice: 100,
        stopLoss: 90,
        takeProfit1: 110,
        executionStatus: 'PENDING',
        lastProcessedCandle: null,
        asset: { symbol: 'BTC/USDT' },
        timeframe: '1h',
        createdAt: new Date('2024-01-01T00:00:00Z'),
        expiresAt: new Date('2024-01-01T06:00:00Z'), // TTL dépassé
        executionEvents: [],
        metadata: {},
      };

      mockPrisma.signal.findUniqueOrThrow.mockResolvedValue(signal);
      // 7h après création (TTL 6h dépassé, < cap 24h) : prix range à 103
      // — ni SL (90) ni TP1 (110) touchés → la thèse se forme encore,
      // le signal reste vivant sans event EXPIRED.
      mockCandleRepo.getSince.mockResolvedValue([
        { openTime: new Date('2024-01-01T07:00:00Z').getTime(), open: 102, high: 104, low: 101, close: 103 },
      ]);

      await service.processSignal('1');

      expect(mockPrisma.signalExecutionEvent.createMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([expect.objectContaining({ type: 'EXPIRED' })]),
        })
      );
      expect(mockPrisma.signal.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: '1' }, data: expect.objectContaining({ lastProcessedCandle: expect.any(Date) }) })
      );
    });

    it('should invalidate a pending signal when SL is touched without entry', async () => {
      const signal = {
        id: '1',
        signal: 'BUY',
        entryPrice: 100,
        stopLoss: 90,
        takeProfit1: 110,
        executionStatus: 'PENDING',
        lastProcessedCandle: null,
        asset: { symbol: 'BTC/USDT' },
        timeframe: '1h',
        createdAt: new Date('2024-01-01T00:00:00Z'),
        expiresAt: new Date('2024-01-01T06:00:00Z'),
        executionEvents: [],
        metadata: {},
      };

      mockPrisma.signal.findUniqueOrThrow.mockResolvedValue(signal);
      // Gap baissier : toute la bougie sous l'entrée, low traverse le SL
      // — setup raté avant remplissage → invalidated_by_stop.
      mockCandleRepo.getSince.mockResolvedValue([
        { openTime: new Date('2024-01-01T01:00:00Z').getTime(), open: 95, high: 95, low: 88, close: 89 },
      ]);

      await service.processSignal('1');

      expect(mockPrisma.signalExecutionEvent.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([expect.objectContaining({ type: 'EXPIRED' })]),
        })
      );
      expect(mockPrisma.signal.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            executionStatus: 'EXPIRED',
            status: 'INVALIDATED',
            isActive: false,
            metadata: expect.objectContaining({ expire_reason: 'invalidated_by_stop' }),
          }),
        })
      );
    });

    it('should expire a pending signal as missed when TP1 is hit without entry', async () => {
      const signal = {
        id: '1',
        signal: 'BUY',
        entryPrice: 100,
        stopLoss: 90,
        takeProfit1: 110,
        executionStatus: 'PENDING',
        lastProcessedCandle: null,
        asset: { symbol: 'BTC/USDT' },
        timeframe: '1h',
        createdAt: new Date('2024-01-01T00:00:00Z'),
        expiresAt: new Date('2024-01-01T06:00:00Z'),
        executionEvents: [],
        metadata: {},
      };

      mockPrisma.signal.findUniqueOrThrow.mockResolvedValue(signal);
      // Gap haussier : bougie entière au-dessus de l'entrée, high ≥ TP1
      // — le move est parti sans nous → missed_move.
      mockCandleRepo.getSince.mockResolvedValue([
        { openTime: new Date('2024-01-01T01:00:00Z').getTime(), open: 111, high: 115, low: 111, close: 112 },
      ]);

      await service.processSignal('1');

      expect(mockPrisma.signal.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            executionStatus: 'EXPIRED',
            status: 'INVALIDATED',
            isActive: false,
            metadata: expect.objectContaining({ expire_reason: 'missed_move' }),
          }),
        })
      );
    });

    it('should expire a pending signal at the hard cap even if still ranging', async () => {
      const signal = {
        id: '1',
        signal: 'BUY',
        entryPrice: 100,
        stopLoss: 90,
        takeProfit1: 110,
        executionStatus: 'PENDING',
        lastProcessedCandle: null,
        asset: { symbol: 'BTC/USDT' },
        timeframe: '1h',
        createdAt: new Date('2024-01-01T00:00:00Z'),
        expiresAt: new Date('2024-01-01T06:00:00Z'), // cap = +24h
        executionEvents: [],
        metadata: {},
      };

      mockPrisma.signal.findUniqueOrThrow.mockResolvedValue(signal);
      // 25h après création : au-delà du cap 4× TTL → stale_cap.
      mockCandleRepo.getSince.mockResolvedValue([
        { openTime: new Date('2024-01-02T01:00:00Z').getTime(), open: 102, high: 104, low: 101, close: 103 },
      ]);

      await service.processSignal('1');

      expect(mockPrisma.signal.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            executionStatus: 'EXPIRED',
            status: 'INVALIDATED',
            isActive: false,
            metadata: expect.objectContaining({ expire_reason: 'stale_cap' }),
          }),
        })
      );
    });

    it('should expire an ACTIVE signal whose processing window is exhausted (zombie)', async () => {
      // Reproduit le cas prod : entry touchée il y a des semaines, fenêtre
      // 4× TTL entièrement consommée, refetch de la dernière bougie à chaque
      // run → sans ce garde-fou le signal reste ACTIVE indéfiniment.
      const signal = {
        id: '1',
        signal: 'BUY',
        entryPrice: 100,
        stopLoss: 90,
        takeProfit1: 110,
        executionStatus: 'ACTIVE',
        status: 'ACTIVE',
        isActive: true,
        // cap = 2024-01-02T00:00 ; la dernière bougie traitée le dépasse
        lastProcessedCandle: new Date('2024-01-02T01:00:00Z'),
        currentStopLoss: 90,
        asset: { symbol: 'WTI/USD' },
        timeframe: '1h',
        createdAt: new Date('2024-01-01T00:00:00Z'),
        expiresAt: new Date('2024-01-01T06:00:00Z'),
        executionEvents: [{ type: 'ENTRY_HIT', price: 100 }],
        metadata: {},
      };

      mockPrisma.signal.findUniqueOrThrow.mockResolvedValue(signal);

      await service.processSignal('1');

      expect(mockCandleRepo.getSince).not.toHaveBeenCalled();
      expect(mockPrisma.signalExecutionEvent.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([expect.objectContaining({ signalId: '1', type: 'EXPIRED' })]),
        })
      );
      expect(mockPrisma.signal.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            executionStatus: 'EXPIRED',
            status: 'INVALIDATED',
            isActive: false,
            metadata: expect.objectContaining({ expire_reason: 'stale_cap' }),
          }),
        })
      );
    });
  });
});
