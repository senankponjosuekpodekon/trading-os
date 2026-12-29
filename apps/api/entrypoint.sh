#!/bin/sh
set -e

echo "[entrypoint] Running prisma migrate deploy..."
npx prisma migrate deploy 2>&1 || {
  echo "[entrypoint] ERROR: prisma migrate deploy failed."
  echo "[entrypoint] Refusing to auto-resolve: a failed migration must be inspected manually"
  echo "[entrypoint] (prisma migrate resolve --applied/--rolled-back) after verifying"
  echo "[entrypoint] which statements actually ran. Aborting boot."
  exit 1
}

echo "[entrypoint] Running prisma db seed..."
node --experimental-strip-types -e "
const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const prisma = new PrismaClient();
async function main() {
  const markets = [
    { name: 'Crypto', type: 'CRYPTO' },
    { name: 'Forex', type: 'FOREX' },
    { name: 'Indices', type: 'INDICES' },
    { name: 'Commodities', type: 'COMMODITIES' },
    { name: 'Synthetic', type: 'SYNTHETIC' },
    { name: 'BRVM', type: 'STOCKS' },
  ];
  for (const m of markets) {
    await prisma.market.upsert({ where: { name: m.name }, update: {}, create: m });
  }
  const cryptoMarket = await prisma.market.findUnique({ where: { name: 'Crypto' } });
  const forex  = await prisma.market.findUnique({ where: { name: 'Forex' } });
  const synth  = await prisma.market.findUnique({ where: { name: 'Synthetic' } });
  const commo  = await prisma.market.findUnique({ where: { name: 'Commodities' } });
  const brvm   = await prisma.market.findUnique({ where: { name: 'BRVM' } });
  const assets = [
    { symbol: 'BTC/USDT',  name: 'Bitcoin',           marketId: cryptoMarket.id, baseCurrency: 'USDT' },
    { symbol: 'ETH/USDT',  name: 'Ethereum',           marketId: cryptoMarket.id, baseCurrency: 'USDT' },
    { symbol: 'SOL/USDT',  name: 'Solana',             marketId: cryptoMarket.id, baseCurrency: 'USDT' },
    { symbol: 'BNB/USDT',  name: 'BNB',                marketId: cryptoMarket.id, baseCurrency: 'USDT' },
    { symbol: 'EUR/USD',   name: 'Euro / US Dollar',   marketId: forex.id,  baseCurrency: 'USD' },
    { symbol: 'GBP/USD',   name: 'Pound / US Dollar',  marketId: forex.id,  baseCurrency: 'USD' },
    { symbol: 'USD/JPY',   name: 'Dollar / Yen',       marketId: forex.id,  baseCurrency: 'JPY' },
    { symbol: 'XAU/USD',   name: 'Gold',               marketId: commo.id,  baseCurrency: 'USD' },
    { symbol: 'XAG/USD',   name: 'Silver',             marketId: commo.id,  baseCurrency: 'USD' },
    { symbol: 'V75',       name: 'Volatility 75 Index', marketId: synth.id,  baseCurrency: 'USD' },
    { symbol: 'V100',      name: 'Volatility 100 Index',marketId: synth.id, baseCurrency: 'USD' },
    { symbol: 'BOOM1000',  name: 'Boom 1000 Index',    marketId: synth.id,  baseCurrency: 'USD' },
    { symbol: 'CRASH1000', name: 'Crash 1000 Index',   marketId: synth.id,  baseCurrency: 'USD' },
    { symbol: 'ONTBF', name: 'ONATEL Burkina Faso', marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'SGBF',  name: 'Societe Generale BF', marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'BOABF', name: 'Bank of Africa BF',   marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'ETIT',  name: 'Ecobank Transnational', marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'SIVC',  name: 'SICOGI',              marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'PALC',  name: 'Palm CI',             marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'SOGC',  name: 'SOGB',                marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'SNTS',  name: 'Sonatel',             marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'CIEC',  name: 'CIE',                 marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'NSIC',  name: 'NSIA Banque CI',      marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'ORGT',  name: 'Orange CI',           marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'BICC',  name: 'BICI CI',             marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'CBIBF', name: 'Coris Bank',          marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'ABJC',  name: 'Abidjan.net',         marketId: brvm.id, baseCurrency: 'XOF' },
    { symbol: 'STAC',  name: 'SOLIBRA',             marketId: brvm.id, baseCurrency: 'XOF' },
  ];
  for (const a of assets) {
    await prisma.asset.upsert({ where: { symbol: a.symbol }, update: {}, create: a });
  }
  const emaTrendRsiRules = {
    ema_fast: 20, ema_slow: 50, ema_trend: 200,
    rsi_period: 14, rsi_oversold: 30, rsi_overbought: 70,
    rsi_bullish_zone: 45, rsi_bearish_zone: 55,
    min_confidence: 55, volume_spike_min: 1.3, atr_min_pct: 0.2,
    use_price_action: true, use_sr_zones: true, use_patterns: true,
    timeframes: ['1h', '4h'], trigger: 'BREAKOUT', profiles: ['SWING', 'DAY'],
  };
  await prisma.strategy.upsert({
    where: { name: 'EMA Trend + RSI' },
    update: {},
    create: {
      name: 'EMA Trend + RSI',
      description: 'Tendance EMA 20/50/200 avec confirmation RSI. Analyse sur 4h, entree sur 1h.',
      rules: emaTrendRsiRules,
      analysisTimeframe: '4h',
      entryTimeframe: '1h',
      isActive: true,
    },
  });
  const brvmValueSwingRules = {
    ema_fast: 20, ema_slow: 50, ema_trend: 100, rsi_period: 14,
    rsi_oversold: 30, rsi_overbought: 70, rsi_bullish_zone: 45, rsi_bearish_zone: 55,
    min_confidence: 55, min_dps: 50, volume_spike_min: 1.1,
    use_price_action: true, use_sr_zones: true, use_patterns: true, atr_min_pct: 0.1,
    timeframes: ['1d'], trigger: 'BREAKOUT', profiles: ['INVESTOR', 'SWING'], markets: ['STOCKS'],
    filters: { regime: ['TRENDING_BULL', 'TRENDING_BEAR', 'RANGING'] },
    exit_rules: { sl_atr: 2.0, tp1_atr: 2.5, tp2_atr: 4.0 },
  };
  await prisma.strategy.upsert({
    where: { name: 'BRVM Value Swing' },
    update: {},
    create: {
      name: 'BRVM Value Swing',
      description: 'Swing EMA/RSI adapté aux actions BRVM (données quotidiennes, faible liquidité). Analyse et entrée en 1d.',
      rules: brvmValueSwingRules,
      analysisTimeframe: '1d',
      entryTimeframe: '1d',
      isActive: true,
    },
  });
  const rawPassword = process.env.ADMIN_PASSWORD;
  if (!rawPassword) {
    console.warn('[SECURITY] ADMIN_PASSWORD not set — generating a random one.');
    console.warn('[SECURITY] Set ADMIN_PASSWORD in your .env to use a known password.');
  }
  const adminPassword = await bcrypt.hash(rawPassword || crypto.randomBytes(24).toString('hex'), 12);
  const admin = await prisma.user.upsert({
    where: { email: 'admin@example.com' },
    update: {},
    create: {
      email: 'admin@example.com',
      password: adminPassword,
      name: 'Super Admin',
      role: 'SUPER_ADMIN',
      isActive: true,
    },
  });
  await prisma.portfolio.upsert({
    where: { id: 'default-admin-portfolio' },
    update: {},
    create: { name: 'Mon Portfolio', type: 'PAPER', userId: admin.id },
  });
  console.log('Seed OK: markets, assets, strategy, super admin');
}
main().catch(e => { console.error('Seed failed:', e); process.exit(1); }).finally(() => prisma.\$disconnect());
" 2>&1 || echo "[entrypoint] Seed failed (may already exist)"

echo "[entrypoint] Starting API server..."
exec node dist/main
