import { Injectable, Logger, NotFoundException, BadRequestException, ServiceUnavailableException, ConflictException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ExchangeConnectionsService } from '../exchange-connections/exchange-connections.service';
import { BinanceConnector } from './binance.connector';
import { DerivConnector } from './deriv.connector';
import { BrvmConnector } from './brvm.connector';
import { OandaConnector } from './oanda.connector';
import { Mt5Connector, mt5TagFromIdempotencyKey } from './mt5.connector';
import { ExchangeConnectorFactory } from './interfaces/exchange-connector.interface';
import { ExchangeName } from '../exchange-connections/dto/exchange-connection.dto';
import { ExecuteOrderDto } from './dto/execute-order.dto';
import { ConfirmOrderDto } from './dto/confirm-order.dto';
import { ExecutionGateService } from './execution-gate.service';
import { SystemSettingsService } from '../system-settings/system-settings.service';

const PRIVILEGED_ROLES = new Set(['ADMIN', 'SUPER_ADMIN']);
const MT5_MANUAL_MAX_DAILY = parseInt(process.env.AUTOEXEC_MAX_DAILY ?? '10', 10);

export interface ExecutionContext {
  /** Rôle de l'appelant (JWT). Absent = appel interne (auto-exec, déjà soumis à ses propres gardes). */
  role?: string;
  internal?: boolean;
}

@Injectable()
export class ExecutionService {
  private readonly logger = new Logger(ExecutionService.name);

  constructor(
    private prisma: PrismaService,
    private exchangeConnections: ExchangeConnectionsService,
    private gate: ExecutionGateService,
    private binance: BinanceConnector,
    private deriv: DerivConnector,
    private brvm: BrvmConnector,
    private oanda: OandaConnector,
    private mt5: Mt5Connector,
    private settings: SystemSettingsService,
  ) {
    ExchangeConnectorFactory.register(binance);
    ExchangeConnectorFactory.register(deriv);
    ExchangeConnectorFactory.register(brvm);
    ExchangeConnectorFactory.register(oanda);
    ExchangeConnectorFactory.register(mt5);
  }

  async executeOrder(userId: string, dto: ExecuteOrderDto, ctx: ExecutionContext = {}) {
    // Kill-switch persisté, fail-closed : couvre aussi le chemin manuel.
    const ks = await this.settings.getKillSwitch();
    if (ks.disabled) {
      throw new ServiceUnavailableException(`Exécution désactivée (kill-switch): ${ks.reason ?? 'no reason'}`);
    }

    const creds = await this.exchangeConnections.getDecryptedCredentials(userId, dto.connectionId);

    const connector = ExchangeConnectorFactory.get(creds.exchange as ExchangeName);
    if (!connector) {
      throw new BadRequestException(
        `Exchange "${creds.exchange}" non supporté. Exchanges disponibles: ${ExchangeConnectorFactory.supported().join(', ')}`
      );
    }

    // MT5 : le compte du bridge est partagé → réservé aux admins (hors appel
    // interne de l'auto-exec), avec SL obligatoire et plafond journalier.
    if (creds.exchange === 'MT5' && !ctx.internal) {
      if (!ctx.role || !PRIVILEGED_ROLES.has(ctx.role)) {
        throw new ForbiddenException('Ordres MT5 réservés aux administrateurs');
      }
      if (!(dto.stopLoss ?? dto.stopPrice)) {
        throw new BadRequestException('Stop-loss obligatoire pour un ordre MT5');
      }
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      const filled = await this.prisma.executionAttempt.count({
        where: { connectionId: dto.connectionId, status: 'FILLED', createdAt: { gte: dayStart } },
      });
      if (filled >= MT5_MANUAL_MAX_DAILY) {
        throw new BadRequestException(`Plafond journalier MT5 atteint (${MT5_MANUAL_MAX_DAILY})`);
      }
    }

    // ── Pre-execution validation ──────────────────────────────────────
    let signalData: any = null;
    let gateZone: any = null;

    // Anti-doublon + correlation risk: apply to ALL orders (manual + signal-based)
    if (dto.portfolioId) {
      const portfolio = await this.prisma.portfolio.findFirst({
        where: { id: dto.portfolioId, userId },
      });
      if (!portfolio) {
        throw new NotFoundException('Portfolio not found');
      }

      const asset = await this.prisma.asset.findUnique({ where: { symbol: dto.symbol } });
      if (asset) {
        await this.gate.checkDuplicate(dto.portfolioId, asset.id);
      }
      await this.gate.checkCorrelationRisk(dto.portfolioId, dto.symbol, dto.side as 'BUY' | 'SELL');

      // Execution gate: only for signal-based orders (needs signal SL/TP/zone)
      if (dto.signalId) {
        // Prix serveur uniquement : le prix fourni par le client ne sert jamais au gate.
        const fillPrice = await this._estimateFillPrice(dto.symbol, connector, creds);
        if (!fillPrice) {
          throw new BadRequestException('Cannot estimate fill price for gate validation');
        }

        const portfolioType = portfolio.type as 'PAPER' | 'LIVE';
        const { signal, gateResult } = await this.gate.validateSignalExecution(
          dto.signalId,
          portfolio.id,
          fillPrice,
          portfolioType,
        );
        if (signal.asset.symbol !== dto.symbol || signal.signal !== dto.side) {
          throw new BadRequestException('Signal does not match order symbol or side');
        }
        signalData = signal;
        gateZone = gateResult.zone ?? null;

        this.logger.log(
          `Pre-execution gate passed: signal=${dto.signalId} symbol=${dto.symbol} ` +
          `fillPrice=${fillPrice} zone=${gateZone ? `[${gateZone.lower}, ${gateZone.upper}]` : 'N/A'}`,
        );
      }
    }

    const idempotencyKey = dto.idempotencyKey ?? (
      dto.signalId && dto.portfolioId ? `signal:${dto.portfolioId}:${dto.signalId}` : undefined
    );
    let attempt: any = null;
    if (idempotencyKey) {
      try {
        attempt = await this.prisma.executionAttempt.create({
          data: {
            idempotencyKey,
            signalId: dto.signalId,
            portfolioId: dto.portfolioId,
            connectionId: dto.connectionId,
            symbol: dto.symbol,
            side: dto.side,
            quantity: dto.quantity,
          },
        });
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err;
        const existing = await this.prisma.executionAttempt.findUnique({ where: { idempotencyKey } });
        if (existing?.status === 'FILLED' && existing.result) {
          // Anti cross-user : un résultat stocké n'est rejoué que si la
          // tentative appartient à la connexion du caller. Sinon la clé est
          // traitée comme occupée par un ordre inconnu.
          if (existing.connectionId !== dto.connectionId) {
            throw new ConflictException('ORDER_ALREADY_IN_PROGRESS_OR_UNKNOWN');
          }
          return existing.result;
        }
        throw new ConflictException('ORDER_ALREADY_IN_PROGRESS_OR_UNKNOWN');
      }
    }

    this.logger.log(`Executing order: user=${userId} exchange=${creds.exchange} symbol=${dto.symbol} side=${dto.side} type=${dto.type} qty=${dto.quantity}`);

    let result;
    try {
      result = await connector.placeOrder(creds.apiKey, creds.apiSecret, {
        symbol: dto.symbol,
        side: dto.side,
        type: dto.type,
        quantity: dto.quantity,
        price: dto.price,
        timeInForce: dto.timeInForce,
        // MT5 lit stopPrice comme SL broker-side ; takeProfit idem.
        stopPrice: dto.stopPrice ?? dto.stopLoss,
        takeProfit: dto.takeProfit,
        ...(idempotencyKey && { clientTag: mt5TagFromIdempotencyKey(idempotencyKey) }),
      });
    } catch (err: any) {
      await this.exchangeConnections.markValidated(userId, dto.connectionId, false, err?.message);
      if (attempt) {
        const status = err?.getStatus?.() ?? err?.response?.status ?? err?.status;
        await this.prisma.executionAttempt.update({
          where: { idempotencyKey: attempt.idempotencyKey },
          data: { status: status != null && status < 500 ? 'FAILED' : 'UNKNOWN' },
        });
      }
      throw err;
    }

    await this.exchangeConnections.markValidated(userId, dto.connectionId, true);

    const response = {
      success: true,
      exchange: creds.exchange,
      orderId: result.orderId,
      symbol: result.symbol,
      side: result.side,
      type: result.type,
      status: result.status,
      executedQty: result.executedQty,
      avgPrice: result.avgPrice,
      transactTime: result.transactTime,
      ...(result.raw?.ticket && { manualTicket: result.raw.ticket }),
      ...(result.raw?.brokerInstructions && { brokerInstructions: result.raw.brokerInstructions }),
    };
    if (attempt) {
      await this.prisma.executionAttempt.update({
        where: { idempotencyKey: attempt.idempotencyKey },
        data: { status: 'FILLED', brokerOrderId: String(result.orderId), result: response as any },
      });
    }

    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'ORDER_EXECUTED',
        resource: 'execution',
        details: {
          exchange: creds.exchange,
          symbol: dto.symbol,
          side: dto.side,
          type: dto.type,
          quantity: dto.quantity,
          orderId: result.orderId,
          status: result.status,
          avgPrice: result.avgPrice,
          signalId: dto.signalId,
          gateZone,
        },
      },
    });

    if (dto.portfolioId) {
      await this.createPositionFromOrder(userId, dto, result, signalData);
    }

    this.logger.log(`Order executed: exchange=${creds.exchange} orderId=${result.orderId} status=${result.status}`);

    return response;
  }

  private async _estimateFillPrice(symbol: string, connector: any, creds: any): Promise<number | null> {
    try {
      const ticker = await connector.getTickerPrice?.(creds.apiKey, creds.apiSecret, symbol);
      if (ticker && typeof ticker === 'number') return ticker;
      if (ticker && ticker.price) return parseFloat(ticker.price);
    } catch {
      // fallback below
    }
    return null;
  }

  async validateConnection(userId: string, connectionId: string) {
    const creds = await this.exchangeConnections.getDecryptedCredentials(userId, connectionId);

    const connector = ExchangeConnectorFactory.get(creds.exchange as ExchangeName);
    if (!connector) {
      throw new BadRequestException(
        `Exchange "${creds.exchange}" non supporté pour validation.`
      );
    }

    const valid = await connector.validateCredentials(creds.apiKey, creds.apiSecret);
    await this.exchangeConnections.markValidated(userId, connectionId, valid, valid ? undefined : 'Credential validation failed');

    return { valid, exchange: creds.exchange };
  }

  async getBalance(userId: string, connectionId: string) {
    const creds = await this.exchangeConnections.getDecryptedCredentials(userId, connectionId);

    const connector = ExchangeConnectorFactory.get(creds.exchange as ExchangeName);
    if (!connector) {
      throw new BadRequestException(
        `Exchange "${creds.exchange}" non supporté pour le solde.`
      );
    }

    return connector.getAccountBalance(creds.apiKey, creds.apiSecret);
  }

  async getSupportedExchanges() {
    return ExchangeConnectorFactory.supported().map(name => ({
      exchange: name,
      supported: true,
    }));
  }

  async confirmOrder(userId: string, dto: ConfirmOrderDto) {
    const position = await this.prisma.position.findFirst({
      where: { id: dto.positionId },
      include: { portfolio: true, asset: { select: { symbol: true } } },
    });
    if (!position) throw new NotFoundException('Position not found');
    if (position.portfolio.userId !== userId) throw new NotFoundException('Position not found');
    if (position.status !== 'PENDING') {
      throw new BadRequestException(`Position is not PENDING (current: ${position.status})`);
    }

    const updateData: any = { status: 'OPEN' };
    if (dto.fillPrice) updateData.entryPrice = dto.fillPrice;
    if (dto.fillQuantity) {
      updateData.quantity = dto.fillQuantity;
      updateData.originalQuantity = dto.fillQuantity;
    }

    const updated = await this.prisma.position.update({
      where: { id: dto.positionId },
      data: updateData,
    });

    this.logger.log(
      `Position confirmed: id=${dto.positionId} symbol=${position.asset.symbol} ` +
      `fillPrice=${dto.fillPrice ?? 'N/A'} fillQty=${dto.fillQuantity ?? 'N/A'}`,
    );

    await this.prisma.auditLog.create({
      data: {
        userId,
        action: 'POSITION_CONFIRMED',
        resource: 'execution',
        details: {
          positionId: dto.positionId,
          symbol: position.asset.symbol,
          fillPrice: dto.fillPrice,
          fillQuantity: dto.fillQuantity,
        },
      },
    });

    return { success: true, position: updated };
  }

  private async createPositionFromOrder(userId: string, dto: ExecuteOrderDto, result: any, signalData?: any) {
    const portfolio = await this.prisma.portfolio.findFirst({
      where: { id: dto.portfolioId, userId },
    });
    if (!portfolio || !dto.portfolioId) return;

    const asset = await this.prisma.asset.findUnique({ where: { symbol: dto.symbol } });
    if (!asset) {
      this.logger.warn(`Asset not found for symbol ${dto.symbol} — position not created`);
      return;
    }

    // ── Populate SL/TP: priority DTO > signal > null ──────────────────
    const stopLoss =
      dto.stopLoss ??
      (signalData?.stopLoss ? parseFloat(signalData.stopLoss.toString()) : null);
    const takeProfit =
      dto.takeProfit ??
      (signalData?.takeProfit1 ? parseFloat(signalData.takeProfit1.toString()) : null);
    const takeProfit2 =
      dto.takeProfit2 ??
      (signalData?.takeProfit2 ? parseFloat(signalData.takeProfit2.toString()) : null);
    const trailingStop = stopLoss; // initialize trailing stop at SL

    const entryPrice = parseFloat(result.avgPrice) || dto.price || 0;
    const executedQty = parseFloat(result.executedQty) || 0;
    const quantity = executedQty || dto.quantity;
    // Sans fill prouvé (quantité exécutée nulle ou prix d'entrée inconnu) la
    // position reste PENDING : jamais OPEN sur la foi de la quantité demandée.
    const unconfirmed = executedQty <= 0 || entryPrice <= 0;

    const position = await this.prisma.position.create({
      data: {
        portfolioId: dto.portfolioId,
        assetId: asset.id,
        direction: dto.side as any,
        status: result.status === 'MANUAL' || unconfirmed ? 'PENDING' : 'OPEN',
        entryPrice,
        quantity,
        originalQuantity: quantity,
        stopLoss,
        takeProfit,
        takeProfit2,
        trailingStop,
        signalId: dto.signalId,
      },
    });

    this.logger.log(
      `Position created from order: portfolio=${dto.portfolioId} symbol=${dto.symbol} ` +
      `SL=${stopLoss ?? '—'} TP=${takeProfit ?? '—'} TP2=${takeProfit2 ?? '—'} ` +
      `status=${position.status}`,
    );
  }

  // ── Gestion directe MT5 — l'utilisateur doit posséder une connexion
  // MT5 active (le compte du bridge est partagé ; le magic 20261118
  // borne toutes les opérations aux ordres trading-os).

  private async _requireMt5Connection(userId: string) {
    const conn = await this.prisma.exchangeConnection.findFirst({
      where: { userId, exchange: 'MT5' as any, isActive: true },
      select: { id: true },
    });
    if (!conn) {
      throw new BadRequestException('Aucune connexion MT5 active — configurez-la dans Settings → Exchanges.');
    }
    return conn;
  }

  async mt5Positions(userId: string) {
    await this._requireMt5Connection(userId);
    return this.mt5.getPositions();
  }

  async mt5CloseSymbol(userId: string, symbol: string) {
    await this._requireMt5Connection(userId);
    const res = await this.mt5.closeSymbol(symbol);
    this.logger.log(`MT5 close ${symbol} by user ${userId}: ${JSON.stringify(res).slice(0, 300)}`);
    return res;
  }

  async mt5CloseAll(userId: string) {
    await this._requireMt5Connection(userId);
    const res = await this.mt5.closeAll();
    this.logger.log(`MT5 close-all by user ${userId}: ${JSON.stringify(res).slice(0, 300)}`);
    return res;
  }

  async mt5ModifyStops(userId: string, symbol: string, sl?: number, tp?: number) {
    await this._requireMt5Connection(userId);
    const res = await this.mt5.modifyStops(symbol, sl, tp);
    this.logger.log(`MT5 modify ${symbol} sl=${sl} tp=${tp} by user ${userId}: ${JSON.stringify(res).slice(0, 300)}`);
    return res;
  }
}
