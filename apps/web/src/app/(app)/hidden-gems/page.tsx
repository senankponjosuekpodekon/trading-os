'use client';
import { safeHref } from '@/lib/safe-url';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Gem, RefreshCw, TrendingUp, AlertTriangle, ExternalLink, Filter, FlaskConical } from 'lucide-react';
import { useState } from 'react';

export default function HiddenGemsPage() {
  const queryClient = useQueryClient();
  const [minLiquidity, setMinLiquidity] = useState(50000);
  const [minVolume, setMinVolume] = useState(150000);
  const [maxVolume, setMaxVolume] = useState(800000);
  const [limit, setLimit] = useState(50);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['hidden-gems', minLiquidity, minVolume, maxVolume, limit],
    queryFn: async () => {
      const res = await api.get('/ai/ml/hidden-gems', {
        params: { min_liquidity: minLiquidity, min_volume: minVolume, max_volume: maxVolume || undefined, limit },
      });
      return res.data;
    },
    staleTime: 1000 * 60 * 10,
  });

  const { data: paper } = useQuery({
    queryKey: ['gem-paper-stats'],
    queryFn: async () => (await api.get('/ai/ml/gem-paper/stats')).data,
    refetchInterval: 60_000,
  });

  const { data: smStatus } = useQuery({
    queryKey: ['smart-money-status'],
    queryFn: async () => (await api.get('/ml/smart-money/status')).data,
    staleTime: 600_000,
  });

  const handleRefresh = async () => {
    await refetch();
    queryClient.invalidateQueries({ queryKey: ['hidden-gems'] });
  };

  const gems = data?.gems || [];

  const scoreColor = (score: number) => {
    if (score >= 70) return 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20';
    if (score >= 50) return 'text-yellow-400 bg-yellow-500/10 border-yellow-500/20';
    if (score >= 30) return 'text-orange-400 bg-orange-500/10 border-orange-500/20';
    return 'text-red-400 bg-red-500/10 border-red-500/20';
  };

  return (
    <>
      <div className="p-6 space-y-6">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Gem className="w-6 h-6 text-purple-400" />
            <div>
              <h1 className="text-xl font-bold text-white">Hidden Gems</h1>
              <p className="text-sm text-gray-400">Early alpha — undervalued tokens with momentum</p>
            </div>
          </div>
          <button
            onClick={handleRefresh}
            className="flex items-center gap-2 px-3 py-2 text-sm text-gray-300 bg-gray-800 hover:bg-gray-700 rounded-lg transition"
          >
            <RefreshCw className="w-4 h-4" /> Refresh
          </button>
        </div>

        {/* Filters */}
        <div className="flex items-center gap-4 p-4 bg-gray-900 border border-gray-800 rounded-xl">
          <Filter className="w-4 h-4 text-gray-500" />
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-400">Min Liquidity</label>
            <input
              type="number"
              value={minLiquidity}
              onChange={(e) => setMinLiquidity(Number(e.target.value))}
              className="w-28 px-2 py-1 text-sm bg-gray-800 border border-gray-700 rounded text-white"
            />
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-400">Min Volume</label>
            <input
              type="number"
              value={minVolume}
              onChange={(e) => setMinVolume(Number(e.target.value))}
              className="w-28 px-2 py-1 text-sm bg-gray-800 border border-gray-700 rounded text-white"
            />
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-400" title="Plafond anti exit-liquidity : au-delà, le token est déjà pompé">Max Volume</label>
            <input
              type="number"
              value={maxVolume}
              onChange={(e) => setMaxVolume(Number(e.target.value))}
              className="w-28 px-2 py-1 text-sm bg-gray-800 border border-gray-700 rounded text-white"
            />
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-400">Limit</label>
            <input
              type="number"
              min={1}
              max={100}
              value={limit}
              onChange={(e) => setLimit(Math.min(100, Math.max(1, Number(e.target.value) || 1)))}
              className="w-16 px-2 py-1 text-sm bg-gray-800 border border-gray-700 rounded text-white"
            />
          </div>
        </div>

        {isLoading && <div className="text-gray-400 text-center py-12">Scanning DEX for hidden gems...</div>}
        {isError && <div className="text-red-400 text-center py-12">Failed to load hidden gems</div>}

        {data && (
          <div className="text-sm text-gray-400">{data.summary}</div>
        )}
        {smStatus?.judged_tokens > 0 && (
          <div className="text-xs text-gray-500" title="Index smart-money construit sur les issues réelles mesurées par nos snapshots">
            Index smart-money : {smStatus.judged_tokens} tokens jugés ·{' '}
            {Object.values(smStatus.chains || {}).reduce((a: number, c: any) => a + (c.wallets || 0), 0)} acheteurs précoces gagnants repérés ·{' '}
            {Object.values(smStatus.chains || {}).reduce((a: number, c: any) => a + (c.deployers || 0), 0)} créateurs à track record ·{' '}
            {Object.values(smStatus.chains || {}).reduce((a: number, c: any) => a + (c.rugs || 0), 0)} créateurs de tokens perdants
          </div>
        )}

        {/* Paper trading */}
        {paper && (paper.open_count > 0 || paper.closed_count > 0) && (
          <div className="p-4 bg-gray-900 border border-gray-800 rounded-xl space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                <FlaskConical className="w-4 h-4 text-cyan-400" />
                Paper Trading — stratégie TP/SL calibrée sur le backtest
              </h2>
              <div className="text-xs text-gray-500">
                {paper.open_count} ouverte(s) · {paper.closed_count} close(s)
                {paper.win_rate_pct != null && (
                  <span> · WR <span className={paper.win_rate_pct >= 50 ? 'text-emerald-400' : 'text-red-400'}>{paper.win_rate_pct}%</span> · avg {paper.avg_perf_pct}%</span>
                )}
              </div>
            </div>
            {paper.open?.length > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2">
                {paper.open.slice(0, 8).map((p: any) => (
                  <div key={p.id} className="px-3 py-2 bg-gray-950 border border-gray-800 rounded-lg text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-white">{p.symbol}</span>
                      <span className="text-gray-500">{p.chain}</span>
                    </div>
                    <div className="text-gray-400 mt-0.5">
                      score {p.entry_score} · restant {p.remaining_pct}%
                    </div>
                    <div className="flex gap-1 mt-1">
                      {p.tp1_hit && <span className="px-1 rounded bg-emerald-500/15 text-emerald-400">TP1</span>}
                      {p.tp2_hit && <span className="px-1 rounded bg-emerald-500/15 text-emerald-400">TP2</span>}
                      {p.tp3_hit && <span className="px-1 rounded bg-cyan-500/15 text-cyan-400">TP3</span>}
                      {p.tp4_hit && <span className="px-1 rounded bg-purple-500/15 text-purple-400">🌙</span>}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {paper.closed?.length > 0 && (
              <div className="text-xs text-gray-500">
                Dernières sorties : {paper.closed.slice(0, 5).map((c: any) => (
                  <span key={c.id} className={c.total_perf_pct >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                    {' '}{c.symbol} {c.total_perf_pct >= 0 ? '+' : ''}{c.total_perf_pct}% ·
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Gems grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {gems.map((gem: any, i: number) => (
            <div key={i} className="p-4 bg-gray-900 border border-gray-800 rounded-xl hover:border-gray-700 transition">
              <div className="flex items-start justify-between mb-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-bold text-white">{gem.symbol}</span>
                    <span className="text-xs text-gray-500">{gem.chain}</span>
                    {gem.narrative && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded border border-purple-500/40 bg-purple-500/10 text-purple-300">
                        {gem.narrative}
                      </span>
                    )}
                    {gem.moonshot && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded border border-yellow-500/50 bg-yellow-500/10 text-yellow-300 font-semibold">
                        🚀 MOONSHOT
                      </span>
                    )}
                    {gem.under_the_radar && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded border border-cyan-500/50 bg-cyan-500/10 text-cyan-300 font-semibold" title="Métriques fortes, attention sociale quasi nulle — candidat sous-évalué">
                        ◉ SOUS LE RADAR
                      </span>
                    )}
                    {gem.smart_money && (gem.smart_money.smart_wallets > 0 || gem.smart_money.deployer_wins > 0) && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded border border-emerald-500/50 bg-emerald-500/10 text-emerald-300 font-semibold"
                        title={`Des acteurs expérimentés sont présents :${gem.smart_money.smart_wallets > 0 ? ` ${gem.smart_money.smart_wallets} acheteur(s) précoce(s) déjà gagnant(s) sur d'autres tokens.` : ''}${gem.smart_money.deployer_wins > 0 ? ` Le créateur a déjà lancé ${gem.smart_money.deployer_wins} token(s) gagnant(s).` : ''}`}>
                        🧠 SMART MONEY
                      </span>
                    )}
                    {gem.upside && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded border border-emerald-500/50 bg-emerald-500/10 text-emerald-300 font-semibold" title={`Plafond théorique : mcap du leader ${gem.upside.benchmark} ($${(gem.upside.benchmark_mcap / 1e9).toFixed(1)}B) ÷ FDV du token — pas une prédiction`}>
                        Potentiel {gem.upside.bucket}
                      </span>
                    )}
                    {gem.ml_win_prob != null && (
                      <span className={`text-[10px] px-1.5 py-0.5 rounded border font-semibold ${gem.ml_win_prob >= 0.6 ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-300' : 'border-gray-600 bg-gray-800 text-gray-400'}`} title="Probabilité ML (régression logistique calibrée sur nos snapshots) que le token gagne ≥20% sous 24h — s'améliore chaque nuit">
                        ML {Math.round(gem.ml_win_prob * 100)}%
                      </span>
                    )}
                    {gem.analyst_conviction != null && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded border border-blue-500/40 bg-blue-500/10 text-blue-300 font-semibold" title="Conviction de l'analyste LLM (0-100) — feature entraînable du modèle">
                        Analyste {gem.analyst_conviction}
                      </span>
                    )}
                    {gem.posture && (
                      <span className={`text-[10px] px-1.5 py-0.5 rounded border font-semibold ${gem.posture.action === 'ÉVITER' ? 'border-red-500/50 bg-red-500/10 text-red-300' : gem.posture.action === 'MOMENTUM' || gem.posture.action === 'ACCUMULER' ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-300' : 'border-gray-600 bg-gray-800 text-gray-300'}`} title={`${gem.posture.reason} — synthèse des règles du moteur, pas un conseil financier`}>
                        {gem.posture.action}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-gray-400 mt-0.5">{gem.name}</p>
                  {gem.llm_comment && (
                    <p className="text-[11px] text-gray-300 italic mt-1 leading-snug border-l-2 border-cyan-500/40 pl-2">
                      {gem.llm_comment}
                    </p>
                  )}
                </div>
                <div className={`px-2 py-1 rounded-md text-sm font-bold border ${scoreColor(gem.gem_score)}`}>
                  {gem.gem_score}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 text-xs mb-3">
                <div>
                  <p className="text-gray-500">Liquidity</p>
                  <p className="text-gray-300">${(gem.liquidity / 1000).toFixed(0)}K</p>
                </div>
                <div>
                  <p className="text-gray-500">Volume 24h</p>
                  <p className="text-gray-300">${(gem.volume_24h / 1000).toFixed(0)}K</p>
                </div>
                <div>
                  <p className="text-gray-500">24h Change</p>
                  <p className={gem.price_change_24h >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                    {gem.price_change_24h >= 0 ? '+' : ''}{gem.price_change_24h.toFixed(1)}%
                  </p>
                </div>
              </div>

              {gem.onchain?.available && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs mb-3 pb-3 border-b border-gray-800">
                  {gem.onchain.holder_count > 0 && (
                    <span className="text-gray-400">
                      <span className="text-gray-500">Holders:</span> {gem.onchain.holder_count.toLocaleString()}
                    </span>
                  )}
                  {gem.onchain.top10_pct > 0 && (
                    <span className={gem.onchain.top10_pct > 50 ? 'text-red-400' : 'text-gray-400'}>
                      <span className="text-gray-500">Top10:</span> {gem.onchain.top10_pct}%
                    </span>
                  )}
                  {gem.onchain.lp_locked_pct > 0 && (
                    <span className={gem.onchain.lp_locked_pct >= 40 ? 'text-emerald-400' : 'text-orange-400'}>
                      <span className="text-gray-500">LP:</span> {gem.onchain.lp_locked_pct}% locked
                    </span>
                  )}
                  {gem.onchain.honeypot && (
                    <span className="px-1.5 py-0.5 rounded bg-red-500/20 text-red-400 border border-red-500/40 font-semibold">
                      HONEYPOT
                    </span>
                  )}
                </div>
              )}

              {gem.smart_money && (gem.smart_money.score > 0 || gem.smart_money.deployer_rugs > 0) && (
                <div className="text-xs mb-3 pb-3 border-b border-gray-800 space-y-0.5">
                  <p className="text-gray-500 font-medium">
                    🧠 Smart money <span className="text-gray-600 font-normal">— score {gem.smart_money.score}/100</span>
                  </p>
                  {gem.smart_money.smart_wallets > 0 && (
                    <p className="text-emerald-400/90"
                      title={(gem.smart_money.known_buyers || []).join('\n') || ''}>
                      {gem.smart_money.smart_wallets} acheteur(s) précoce(s) de ce token ont déjà gagné sur d&apos;autres tokens
                    </p>
                  )}
                  {gem.smart_money.deployer_wins > 0 && (
                    <p className="text-emerald-400/90">
                      Le créateur a déjà lancé {gem.smart_money.deployer_wins} token(s) gagnant(s)
                    </p>
                  )}
                  {gem.smart_money.deployer_rugs > 0 && (
                    <p className="text-red-400/90">
                      ⚠ Le créateur est lié à {gem.smart_money.deployer_rugs} token(s) ayant perdu ≥50%
                    </p>
                  )}
                </div>
              )}

              {gem.trajectory?.snapshots >= 3 && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs mb-3 pb-3 border-b border-gray-800">
                  <span className="text-gray-500">Trajectoire {gem.trajectory.tracked_hours}h:</span>
                  {gem.trajectory.holder_growth_pct != null && (
                    <span className={gem.trajectory.holder_growth_pct >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                      holders {gem.trajectory.holder_growth_pct >= 0 ? '+' : ''}{gem.trajectory.holder_growth_pct.toFixed(0)}%
                    </span>
                  )}
                  {gem.trajectory.liquidity_growth_pct != null && (
                    <span className={gem.trajectory.liquidity_growth_pct >= 0 ? 'text-emerald-400' : 'text-red-400'}>
                      liq {gem.trajectory.liquidity_growth_pct >= 0 ? '+' : ''}{gem.trajectory.liquidity_growth_pct.toFixed(0)}%
                    </span>
                  )}
                  {gem.trajectory.buy_ratio_avg != null && (
                    <span className="text-gray-400">
                      buys {(gem.trajectory.buy_ratio_avg * 100).toFixed(0)}%
                    </span>
                  )}
                </div>
              )}

              {gem.reasons?.length > 0 && (
                <div className="space-y-1 mb-2">
                  {gem.reasons.slice(0, 3).map((r: string, j: number) => (
                    <div key={j} className="flex items-start gap-1 text-xs text-emerald-400/80">
                      <TrendingUp className="w-3 h-3 mt-0.5 shrink-0" /> {r}
                    </div>
                  ))}
                </div>
              )}

              {gem.warnings?.length > 0 && (
                <div className="space-y-1 mb-2">
                  {gem.warnings.slice(0, 2).map((w: string, j: number) => (
                    <div key={j} className="flex items-start gap-1 text-xs text-orange-400/80">
                      <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" /> {w}
                    </div>
                  ))}
                </div>
              )}

              {gem.url && (
                <a href={safeHref(gem.url)} target="_blank" rel="noopener noreferrer"
                  className="flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300 mt-2">
                  <ExternalLink className="w-3 h-3" /> View on DEX
                </a>
              )}
            </div>
          ))}
        </div>

        {!isLoading && gems.length === 0 && (
          <div className="text-center py-12 text-gray-500">No hidden gems found with current filters</div>
        )}
      </div>
    </>
  );
}
