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
