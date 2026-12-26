import { SignalPersistenceService } from './signal-persistence.service';

/**
 * saveSignals — vérifie que les champs quality gate de l'engine
 * atterrissent sur la colonne `qualityScore` (pas seulement metadata).
 */
describe('SignalPersistenceService.saveSignals', () => {
  let service: SignalPersistenceService;
  let prisma: any;
  let created: any[];

  const asset = { id: 'a1', symbol: 'EUR/USD', market: { name: 'Forex' } };
  const strategy = { id: 's1', name: 'EMA Trend + RSI' };

  beforeEach(() => {
    created = [];
    prisma = {
      strategy: {
        findFirst: jest.fn().mockResolvedValue(strategy),
        findMany: jest.fn().mockResolvedValue([strategy]),
      },
      asset: {
        findMany: jest.fn().mockResolvedValue([asset]),
      },
      signal: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockImplementation(({ data }) => {
          created.push(data);
          return Promise.resolve({ id: 'sig1', ...data });
        }),
      },
      signalLog: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      signalExecution: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'ex1' }),
      },
      notification: {
        create: jest.fn().mockResolvedValue({ id: 'n1' }),
      },
    };
    const stub = new Proxy({}, { get: () => jest.fn().mockResolvedValue(null) });
    service = new SignalPersistenceService(
      prisma,
      stub as any, // alertService
      { logSignal: jest.fn().mockResolvedValue(null) } as any, // outcomeService
      stub as any, // featureStore
      stub as any, // predictor
      stub as any, // regimeClassifier
      stub as any, // marketData
      stub as any, // quota
      stub as any, // engineHttp
      stub as any, // expectedMove
    );
    // Isole les dépendances réseau internes
    jest.spyOn<any, any>(service as any, '_buildMarketContext').mockResolvedValue(null);
    jest.spyOn<any, any>(service as any, 'fetchExpectedMove').mockResolvedValue(null);
    jest.spyOn<any, any>(service as any, 'predictMlConfidence').mockResolvedValue(null);
    jest.spyOn<any, any>(service as any, 'predictMlRegime').mockResolvedValue(null);
  });

  it('persiste quality_score dans la colonne dédiée', async () => {
    await service.saveSignals([{
      symbol: 'EUR/USD', signal: 'BUY', confidence: 82, timeframe: '4h',
      entry_price: 1.10, stop_loss: 1.09, take_profit_1: 1.12,
      strategy_id: 's1', quality_score: 97,
      quality_flags: ['ok'], indicators: {},
    }]);
    expect(prisma.signal.create).toHaveBeenCalledTimes(1);
    expect(created[0].qualityScore).toBe(97);
    expect(created[0].metadata.quality_score).toBe(97);
  });

  it('qualityScore null quand absent (pas de 0 fallacieux)', async () => {
    await service.saveSignals([{
      symbol: 'EUR/USD', signal: 'SELL', confidence: 75, timeframe: '1h',
      entry_price: 1.10, stop_loss: 1.11, take_profit_1: 1.08,
      strategy_id: 's1', indicators: {},
    }]);
    expect(created[0].qualityScore).toBeNull();
  });

  it('ne déduplique que les exécutions encore PENDING ou ACTIVE', async () => {
    await service.saveSignals([{
      symbol: 'EUR/USD', signal: 'BUY', confidence: 82, timeframe: '4h',
      entry_price: 1.10, stop_loss: 1.09, take_profit_1: 1.12,
      strategy_id: 's1', indicators: {},
    }]);
    expect(prisma.signal.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ executionStatus: { in: ['PENDING', 'ACTIVE'] } }),
    }));
  });

  it('ignore les signaux NEUTRAL et confidence < 50', async () => {
    await service.saveSignals([
      { symbol: 'EUR/USD', signal: 'NEUTRAL', confidence: 90 },
      { symbol: 'EUR/USD', signal: 'BUY', confidence: 40, entry_price: 1.1 },
    ]);
    expect(prisma.signal.create).not.toHaveBeenCalled();
  });
});
