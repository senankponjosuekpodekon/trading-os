import 'reflect-metadata';

// Le client Prisma n'est pas généré dans tous les environnements : on ne dépend que de l'enum.
jest.mock('@prisma/client', () => ({
  UserRole: { TRADER: 'TRADER', INVESTOR: 'INVESTOR', ADMIN: 'ADMIN', SUPER_ADMIN: 'SUPER_ADMIN' },
}));

import { EngineProxyController } from './engine-proxy.controller';
import { ROLES_KEY } from '../common/decorators/roles.decorator';

const proto = EngineProxyController.prototype as any;
const rolesOf = (m: string) => Reflect.getMetadata(ROLES_KEY, proto[m]) as string[] | undefined;

describe('EngineProxyController — accès', () => {
  it.each([
    'riskRegisterPosition', 'riskRecordTrade', 'riskRecordDailyReturn', 'riskUpdateCapital',
    'observabilityMetricsReset', 'mlRegimeTrain', 'mlRegimeAutoTrain', 'ragAddDoc',
  ])('%s est réservé aux admins (état global du moteur)', (method) => {
    expect(typeof proto[method]).toBe('function');
    const roles = rolesOf(method);
    expect(roles).toBeDefined();
    expect(roles).toEqual(expect.arrayContaining(['ADMIN', 'SUPER_ADMIN']));
    expect(roles).not.toContain('TRADER');
  });

  it('échappe les paramètres de chemin (pas de traversée vers d\'autres routes du moteur)', async () => {
    const engine = { get: jest.fn().mockResolvedValue({}), post: jest.fn() };
    const ctrl = new EngineProxyController(engine as any);
    await ctrl.brvmReportBySymbol('../../risk/status');
    expect(engine.get.mock.calls[0][0]).toBe('/brvm/reports/symbol/..%2F..%2Frisk%2Fstatus');
  });

  it('ne relaie plus le paramètre retrain', async () => {
    const engine = { get: jest.fn().mockResolvedValue({}), post: jest.fn() };
    const ctrl = new EngineProxyController(engine as any);
    await (ctrl as any).gemModelStatus('1');
    expect(engine.get).toHaveBeenCalledWith('/ml/hidden-gems/model-status');
  });
});
