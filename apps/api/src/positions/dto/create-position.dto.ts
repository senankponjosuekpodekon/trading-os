import { IsString, IsNumber, IsOptional, IsEnum, IsBoolean, IsPositive, MaxLength } from 'class-validator';

export enum Direction {
  BUY  = 'BUY',
  SELL = 'SELL',
}

export enum TrailingMethod {
  ATR = 'atr',
  SWING = 'swing',
  EMA = 'ema',
  CHANDELIER = 'chandelier',
}

export class CreatePositionDto {
  @IsString()
  portfolioId: string;

  @IsString()
  @MaxLength(30)
  assetSymbol: string;

  @IsEnum(Direction)
  direction: Direction;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsPositive()
  entryPrice: number;

  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsPositive()
  quantity: number;

  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsPositive()
  stopLoss?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsPositive()
  takeProfit?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsPositive()
  takeProfit2?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @IsPositive()
  takeProfit3?: number;

  @IsOptional()
  @IsEnum(TrailingMethod)
  trailingMethod?: TrailingMethod;

  @IsOptional()
  @IsBoolean()
  trailingActive?: boolean;

  @IsOptional()
  @IsString()
  signalId?: string;
}
