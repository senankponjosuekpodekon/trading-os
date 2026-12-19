import { BacktestController } from './backtest.controller';

const mkJob = (userId: string) => ({
  data: { userId },
  getState: jest.fn().mockResolvedValue('completed'),
  progress: 100,
  returnvalue: { secret: 'strategy-params' },
  failedReason: undefined,
});

describe('BacktestController.getJob — propriété', () => {
  const queue: any = { getJob: jest.fn() };
  const ctrl = new BacktestController({} as any, queue);

  it('renvoie le job à son propriétaire', async () => {
    queue.getJob.mockResolvedValue(mkJob('u1'));
    const r: any = await ctrl.getJob({ user: { id: 'u1', role: 'TRADER' } }, '7');
    expect(r.state).toBe('completed');
  });
  it('masque le job d\'un autre utilisateur (même réponse que inexistant)', async () => {
    queue.getJob.mockResolvedValue(mkJob('u1'));
    expect(await ctrl.getJob({ user: { id: 'u2', role: 'TRADER' } }, '7')).toEqual({ status: 'not_found' });
    queue.getJob.mockResolvedValue(undefined);
    expect(await ctrl.getJob({ user: { id: 'u2', role: 'TRADER' } }, '8')).toEqual({ status: 'not_found' });
  });
  it('un admin peut lire n\'importe quel job', async () => {
    queue.getJob.mockResolvedValue(mkJob('u1'));
    const r: any = await ctrl.getJob({ user: { id: 'admin', role: 'ADMIN' } }, '7');
    expect(r.state).toBe('completed');
  });
});
