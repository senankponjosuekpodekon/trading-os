import { AutoExecScheduler } from './auto-exec.scheduler';

/**
 * Phase 1 shadow : _planShadowReentry calcule la tranche T2 théorique
 * (LIMIT dans la zone entry→SL) et la trace en metadata — jamais
 * d'ordre réel envoyé.
 */
describe('AutoExecScheduler._planShadowReentry', () => {
  let service: AutoExecScheduler;
  let prisma: any;
  let updated: any[];

  const makeService = () => {
    updated = [];
    prisma = {
      signal: {
        findUnique: jest.fn().mockResolvedValue({ metadata: { autoexec: { outcome: 'FILLED' } } }),
        update: jest.fn().mockImplementation(({ data }) => { updated.push(data); return Promise.resolve({}); }),
      },
    };
    const stub = new Proxy({}, { get: () => jest.fn().mockResolvedValue(null) });
    service = new AutoExecScheduler(prisma, stub as any, stub as any, stub as any, stub as any);
  };

  const call = (signal: any, entry = 100, sl = 90, qty = 10) =>
    (service as any)._planShadowReentry(signal, entry, sl, qty);

  it('BUY : T2 en dessous de l\'entrée, dans la zone de discount', async () => {
    makeService();
    await call({ id: 's1', signal: 'BUY' });
    const pr = updated[0].metadata.autoexec.planned_reentry;
    expect(pr.status).toBe('shadow');
    expect(pr.direction).toBe('BUY');
    // entry 100, SL 90, dist 10, discount 0.6 → 94
    expect(pr.price).toBeCloseTo(94, 6);
    expect(pr.price).toBeLessThan(100);
    expect(pr.price).toBeGreaterThan(90); // jamais sous le SL
    expect(pr.qty).toBeCloseTo(4, 6);     // 10 × 0.4
    expect(pr.same_stop_loss).toBe(90);
    expect(pr.cancel_if).toEqual(['SL_HIT', 'TP1_HIT', 'stale_cap']);
    // Le plan conserve l'outcome FILLED existant
    expect(updated[0].metadata.autoexec.outcome).toBe('FILLED');
  });

  it('SELL : miroir au-dessus de l\'entrée', async () => {
    makeService();
    await call({ id: 's1', signal: 'SELL' }, 100, 110, 10);
    const pr = updated[0].metadata.autoexec.planned_reentry;
    // entry 100, SL 110, dist 10, discount 0.6 → 106
    expect(pr.price).toBeCloseTo(106, 6);
    expect(pr.price).toBeGreaterThan(100);
    expect(pr.price).toBeLessThan(110);
  });

  it('n\'écrit rien sans distance de stop valide', async () => {
    makeService();
    await call({ id: 's1', signal: 'BUY' }, 100, 100, 10);
    expect(updated).toHaveLength(0);
  });

  it('ne casse jamais le run si la DB échoue', async () => {
    makeService();
    prisma.signal.findUnique.mockRejectedValue(new Error('db down'));
    await expect(call({ id: 's1', signal: 'BUY' })).resolves.toBeUndefined();
  });

  it('désactivé par AUTOEXEC_REENTRY_SHADOW=0', async () => {
    process.env.AUTOEXEC_REENTRY_SHADOW = '0';
    makeService();
    await call({ id: 's1', signal: 'BUY' });
    expect(updated).toHaveLength(0);
    delete process.env.AUTOEXEC_REENTRY_SHADOW;
  });
});


/**
 * AUTOEXEC_MT5_LIMIT / AUTOEXEC_EXCLUDE_SYMBOLS :
 * - conf < 85 + prix runaway → LIMIT passif à l'entrée (au lieu d'attendre)
 * - symbole exclu → skip définitif, jamais d'ordre
 */
describe('AutoExecScheduler LIMIT option + exclusions', () => {
  const sig = (over: any = {}) => ({
    id: 's1', signal: 'BUY', confidence: 82,
    entryPrice: '1.1000', stopLoss: '1.0900', takeProfit1: '1.1200',
    asset: { symbol: 'EUR/USD' }, metadata: {},
    ...over,
  });

  const makeRun = (env: Record<string, string>, signal: any) => {
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
    const prisma: any = {
      exchangeConnection: { findFirst: jest.fn().mockResolvedValue({ id: 'c1', userId: 'u1' }) },
      executionAttempt: { count: jest.fn().mockResolvedValue(0) },
      portfolio: { findFirst: jest.fn().mockResolvedValue({ id: 'p1' }) },
      signal: {
        findMany: jest.fn().mockResolvedValue(signal ? [signal] : []),
        findUnique: jest.fn().mockResolvedValue({ metadata: {} }),
        update: jest.fn().mockResolvedValue({}),
      },
      position: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    // Prix live 1.1500 très au-dessus de l'entrée 1.1000 → runaway pour un BUY.
    const mt5: any = {
      getPositions: jest.fn().mockResolvedValue([]),
      resolveSymbol: jest.fn().mockResolvedValue('EURUSD'),
      getTickerPrice: jest.fn().mockResolvedValue(1.15),
      calculateRiskQuantity: jest.fn().mockResolvedValue(1000),
    };
    const settings: any = { getKillSwitch: jest.fn().mockResolvedValue({ disabled: false }) };
    const execution: any = {
      executeOrder: jest.fn().mockResolvedValue({ success: true, orderId: '7', status: 'NEW', executedQty: '0' }),
    };
    const notifications: any = { push: jest.fn() };
    const svc = new AutoExecScheduler(prisma, execution, mt5, settings, notifications);
    return { svc, execution, prisma };
  };

  afterEach(() => {
    delete process.env.AUTOEXEC_MT5_LIMIT;
    delete process.env.AUTOEXEC_EXCLUDE_SYMBOLS;
  });

  it('conf <85 + runaway : sans l\'option, aucun ordre (wait-pullback)', async () => {
    const { svc, execution } = makeRun({ AUTOEXEC_ENABLED: '1' }, sig());
    await (svc as any)._run();
    expect(execution.executeOrder).not.toHaveBeenCalled();
  });

  it('AUTOEXEC_MT5_LIMIT=1 : pose un LIMIT passif au niveau d\'entrée', async () => {
    const { svc, execution } = makeRun({ AUTOEXEC_ENABLED: '1', AUTOEXEC_MT5_LIMIT: '1' }, sig());
    await (svc as any)._run();
    expect(execution.executeOrder).toHaveBeenCalledTimes(1);
    const dto = execution.executeOrder.mock.calls[0][1];
    expect(dto.type).toBe('LIMIT');
    expect(dto.price).toBe(1.1);
    expect(dto.stopLoss).toBe(1.09);
    // Marqué LIMIT_PLACED, pas FILLED — pas de fill prouvé.
    const update = (svc as any).prisma.signal.update.mock.calls.at(-1)?.[0];
    expect(JSON.stringify(update)).toContain('LIMIT_PLACED');
  });

  it('AUTOEXEC_EXCLUDE_SYMBOLS : symbole exclu → aucun ordre', async () => {
    const { svc, execution } = makeRun(
      { AUTOEXEC_ENABLED: '1', AUTOEXEC_EXCLUDE_SYMBOLS: 'EUR/USD' }, sig());
    await (svc as any)._run();
    expect(execution.executeOrder).not.toHaveBeenCalled();
    const update = (svc as any).prisma.signal.update.mock.calls.at(-1)?.[0];
    expect(JSON.stringify(update)).toContain('exclu');
  });
});
