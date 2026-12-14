'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

type Day = { day: string; signals: number; actionable: number; max_confidence: number | null };
type RejDay = { day: string; n: number };
type PipelineData = {
  windowDays: number;
  lastSignal: { createdAt: string; signal: string; confidence: number } | null;
  silenceHours: number | null;
  daily: Day[];
  rejectionsDaily: RejDay[];
  healthy: boolean;
};

function valid(value: unknown): value is PipelineData {
  const d = value as PipelineData;
  return !!d && Array.isArray(d.daily) && Array.isArray(d.rejectionsDaily);
}

const fmtDay = (d: string) => new Date(d).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });

export function PipelineHealth() {
  const [data, setData] = useState<PipelineData | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    const load = async () => {
      try {
        const res = await api.get('/admin/ops/pipeline', { signal: abort.signal });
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

  const rejByDay = new Map(data.rejectionsDaily.map(r => [r.day.slice(0, 10), r.n]));
  const maxN = Math.max(1, ...data.daily.map(d => d.signals));

  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/50 p-5 space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold text-gray-200">Pipeline de signaux</h2>
        <span className={`text-xs px-2 py-0.5 rounded-full ${
          data.healthy ? 'bg-emerald-500/15 text-emerald-300' : 'bg-red-500/15 text-red-300'
        }`}>
          {data.healthy ? 'Actif' : `Silence ${data.silenceHours ?? '—'}h`}
        </span>
      </div>

      {data.lastSignal && (
        <p className="text-xs text-gray-500">
          Dernier signal : {data.lastSignal.signal} {data.lastSignal.confidence}% —{' '}
          {new Date(data.lastSignal.createdAt).toLocaleString('fr-FR')}
        </p>
      )}

      <div className="space-y-1.5">
        {data.daily.map(d => (
          <div key={d.day} className="flex items-center gap-3 text-xs">
            <span className="w-12 text-gray-500">{fmtDay(d.day)}</span>
            <div className="flex-1 h-2 rounded bg-gray-800 overflow-hidden">
              <div
                className={`h-full rounded ${d.actionable > 0 ? 'bg-emerald-500/70' : 'bg-gray-700'}`}
                style={{ width: `${Math.max(4, (d.signals / maxN) * 100)}%` }}
              />
            </div>
            <span className="w-20 text-right text-gray-400">
              {d.actionable}/{d.signals} · {d.max_confidence ?? 0}%
            </span>
            <span className="w-14 text-right text-gray-600">
              {rejByDay.get(d.day.slice(0, 10)) ?? 0} rej
            </span>
          </div>
        ))}
        {data.daily.length === 0 && (
          <p className="text-xs text-red-400">Aucun signal sur {data.windowDays} jours — pipeline à vérifier.</p>
        )}
      </div>
    </div>
  );
}
