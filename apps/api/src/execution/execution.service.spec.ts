import { ForbiddenException, BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ExecutionService } from './execution.service';

describe('ExecutionService.executeOrder guards', () => {
  const connector = { exchange: 'MT5', placeOrder: jest.fn(), getTickerPrice: jest.fn() };
  const prisma: any = {
    executionAttempt: { count: jest.fn().mockResolvedValue(0), create: jest.fn(), update: jest.fn(), findUnique: jest.fn() },
    portfolio: { findFirst: jest.fn() },
    asset: { findUnique: jest.fn() },
    auditLog: { create: jest.fn() },
    position: { create: jest.fn() },
  };
  const conns: any = {
    getDecryptedCredentials: jest.fn().mockResolvedValue({ exchange: 'MT5', apiKey: 'k', apiSecret: 's' }),
    markValidated: jest.fn(),
  };
  const settings: any = { getKillSwitch: jest.fn().mockResolvedValue({ disabled: false }) };
  const gate: any = { checkDuplicate: jest.fn(), checkCorrelationRisk: jest.fn(), validateSignalExecution: jest.fn() };
  const mk = () => new ExecutionService(
    prisma, conns, gate,
    { exchange: 'BINANCE' } as any, { exchange: 'DERIV' } as any, { exchange: 'BRVM' } as any,
    { exchange: 'OANDA' } as any, connector as any, settings,
  );
  const dto: any = { connectionId: 'c1', symbol: 'V75', side: 'BUY', type: 'MARKET', quantity: 1, stopLoss: 90 };

  beforeEach(() => {
    jest.clearAllMocks();
    settings.getKillSwitch.mockResolvedValue({ disabled: false });
    conns.getDecryptedCredentials.mockResolvedValue({ exchange: 'MT5', apiKey: 'k', apiSecret: 's' });
    prisma.executionAttempt.count.mockResolvedValue(0);
  });

  it('refuses every order when the kill-switch is active', async () => {
    settings.getKillSwitch.mockResolvedValue({ disabled: true, reason: 'test' });
    await expect(mk().executeOrder('u1', dto, { role: 'ADMIN' })).rejects.toThrow(ServiceUnavailableException);
    expect(connector.placeOrder).not.toHaveBeenCalled();
  });

  it('refuses MT5 orders from a non-admin user', async () => {
    await expect(mk().executeOrder('u1', dto, { role: 'USER' })).rejects.toThrow(ForbiddenException);
    expect(connector.placeOrder).not.toHaveBeenCalled();
  });

  it('requires a stop-loss on manual MT5 orders', async () => {
    await expect(mk().executeOrder('u1', { ...dto, stopLoss: undefined }, { role: 'ADMIN' })).rejects.toThrow(BadRequestException);
  });

  it('enforces the daily cap on manual MT5 orders', async () => {
    prisma.executionAttempt.count.mockResolvedValue(9999);
    await expect(mk().executeOrder('u1', dto, { role: 'ADMIN' })).rejects.toThrow(/Plafond journalier/);
  });

  it('lets the internal auto-exec path through the role checks', async () => {
    connector.placeOrder.mockResolvedValue({ orderId: '1', symbol: 'V75', side: 'BUY', type: 'MARKET', status: 'FILLED', executedQty: '1', avgPrice: '100' });
    const res: any = await mk().executeOrder('u1', { ...dto, stopLoss: undefined }, { internal: true });
    expect(res.success).toBe(true);
  });
});
