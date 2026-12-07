'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

type LayerDay = { layer: string; n: number; symbols: number; day: string };
type SymbolLayer = { symbol: string; layer: string; n: number };
type Recent = {
  symbol: string; timeframe: string; direction: string; layer: string;
  reason: string; strategy_name: string | null; entry_price: number | null;
  quality_score: number | null; price_source: string | null; rejected_at: string;
};
type GateData = {
  windowDays: number;
  byLayer: LayerDay[];
  topSymbolLayers: SymbolLayer[];
  recent: Recent[];
};

function valid(value: unknown): value is GateData {
  const d = value as GateData;
  return !!d && Array.isArray(d.byLayer) && Array.isArray(d.topSymbolLayers) && Array.isArray(d.recent);
}

const short = (l: string) => l.replace('quality_gate:', '');

export function GateRejections() {
  const [data, setData] = useState<GateData | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    const load = async () => {
      try {
        const res = await api.get('/admin/ops/gate-rejections', { signal: abort.signal });
        if (!valid(res.data)) throw new Error('invalid');
        setData(res.data);
        setError(false);
      } catch {
        if (!abort.signal.aborted) setError(true);
      }
    };
    load();
    const t = setInterval(load, 60_000);
    return () => { abort.abort(); clearInterval(t); };
  }, []);

  if (error) return null;
  if (!data) return null;

  // Agrégat 7j par layer (toutes dates confondues)
  const totals = new Map<string, number>();
  for (const r of data.byLayer) totals.set(r.layer, (totals.get(r.layer) ?? 0) + r.n);
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const max = sorted[0]?.[1] ?? 1;
  const total = sorted.reduce((s, [, n]) => s + n, 0);

  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/50 p-5 space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-gray-200">Quality Gate — rejets ({data.windowDays}j)</h2>
        <span className="text-xs text-gray-500">{total} signaux neutralisés</span>
      </div>

      <div className="space-y-1.5">
        {sorted.map(([layer, n]) => (
          <div key={layer} className="flex items-center gap-2 text-xs">
            <span className="w-32 shrink-0 font-mono text-gray-400">{short(layer)}</span>
            <div className="h-2 rounded bg-gray-800 flex-1 overflow-hidden">
              <div className="h-full bg-amber-500/70" style={{ width: `${(n / max) * 100}%` }} />
            </div>
            <span className="w-10 text-right text-gray-300">{n}</span>
          </div>
        ))}
        {!sorted.length && <p className="text-xs text-gray-500">Aucun rejet sur la période.</p>}
      </div>

      {data.recent.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-gray-500 uppercase">
              <tr>
                <th className="py-1 text-left">Heure</th>
                <th className="text-left">Symbole</th>
                <th className="text-left">Dir</th>
                <th className="text-left">Layer</th>
                <th className="text-left">Raison</th>
                <th className="text-left">Source</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800/50">
              {data.recent.slice(0, 15).map((r, i) => (
                <tr key={i} className="text-gray-400">
                  <td className="py-1 font-mono">{new Date(r.rejected_at).toLocaleString('fr-FR', { day: '2-digit', hour: '2-digit', minute: '2-digit' })}</td>
                  <td className="font-mono">{r.symbol}</td>
                  <td>{r.direction}</td>
                  <td className="font-mono text-amber-400/80">{short(r.layer)}</td>
                  <td className="max-w-xs truncate" title={r.reason}>{r.reason}</td>
                  <td className="text-gray-500">{r.price_source ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
