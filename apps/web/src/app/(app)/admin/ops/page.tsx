'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Settings, Cpu } from 'lucide-react';
import { Mt5ReadStatus } from '@/components/Mt5ReadStatus';
import { GateRejections } from '@/components/GateRejections';
import { PipelineHealth } from '@/components/PipelineHealth';

interface CronConfig {
  name: string;
  enabled: boolean;
  description: string;
  lastRun?: string;
  lastError?: string;
}

export default function AdminOpsPage() {
  const [crons, setCrons] = useState<CronConfig[]>([]);
  const [maintenance, setMaintenance] = useState(false);
  const [registration, setRegistration] = useState(true);
  const [autoTrader, setAutoTrader] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  const fetchCrons = () => {
    api.get('/admin/ops/crons')
      .then(res => setCrons(res.data))
      .catch(() => setError('Impossible de charger les crons'))
      .finally(() => setLoading(false));
  };

  const fetchMaintenance = () => {
    api.get('/admin/ops/maintenance')
      .then(res => setMaintenance(res.data.enabled))
      .catch(() => setError('Impossible de charger le mode maintenance'));
  };

  const fetchRegistration = () => {
    api.get('/admin/ops/auto-trader')
      .then(res => setAutoTrader(res.data.enabled))
      .catch(() => {});
    api.get('/admin/ops/registration')
      .then(res => setRegistration(res.data.enabled))
      .catch(() => setError('Impossible de charger le statut des inscriptions'));
  };

  useEffect(() => {
    fetchCrons();
    fetchMaintenance();
    fetchRegistration();
  }, []);

  const toggleCron = async (name: string, enabled: boolean) => {
    setSaving(name);
    try {
      await api.patch('/admin/ops/crons', { name, enabled });
      setCrons(prev => prev.map(c => c.name === name ? { ...c, enabled } : c));
    } catch {
      setError('Impossible de mettre à jour le cron');
    } finally {
      setSaving(null);
    }
  };

  const toggleMaintenance = async (enabled: boolean) => {
    setSaving('maintenance');
    try {
      await api.patch('/admin/ops/maintenance', { enabled });
      setMaintenance(enabled);
    } catch {
      setError('Impossible de mettre à jour le mode maintenance');
    } finally {
      setSaving(null);
    }
  };

  const toggleRegistration = async (enabled: boolean) => {
    setSaving('registration');
    try {
      await api.patch('/admin/ops/registration', { enabled });
      setRegistration(enabled);
    } catch {
      setError('Impossible de mettre à jour les inscriptions');
    } finally {
      setSaving(null);
    }
  };

  const toggleAutoTrader = async (enabled: boolean) => {
    setSaving('auto-trader');
    try {
      await api.patch('/admin/ops/auto-trader', { enabled });
      setAutoTrader(enabled);
    } catch {
      setError("Impossible de mettre à jour l'AutoPilot");
    } finally {
      setSaving(null);
    }
  };

  return (
    <>
    <div className="p-6">
      <div className="flex items-center gap-2 mb-6">
        <Cpu className="w-6 h-6 text-emerald-400" />
        <h1 className="text-2xl font-bold text-white">Gestion des crons</h1>
      </div>

      <Mt5ReadStatus />

      <div className="mt-6 space-y-6">
        <PipelineHealth />
        <GateRejections />
      </div>

      {loading && <p className="text-gray-500">Chargement…</p>}
      {error && <p className="text-red-400">{error}</p>}

      <div className="mb-6 space-y-4">
        <div className="p-4 bg-gray-900 border border-gray-800 rounded-xl">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold text-white">Mode maintenance</h2>
              <p className="text-sm text-gray-400">
                Bloque l&apos;app pour tous les users sauf les admins (page /maintenance)
              </p>
            </div>
            <div className="flex items-center">
              <button
                onClick={() => toggleMaintenance(!maintenance)}
                disabled={saving === 'maintenance'}
                aria-label="Basculer le mode maintenance"
                className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                  maintenance ? 'bg-amber-500' : 'bg-gray-700'
                } ${saving === 'maintenance' ? 'opacity-50' : ''}`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    maintenance ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
              <span className={`ml-2 text-xs ${maintenance ? 'text-amber-400' : 'text-gray-500'}`}>
                {maintenance ? 'Activé' : 'Désactivé'}
              </span>
            </div>
          </div>
        </div>

        <div className="p-4 bg-gray-900 border border-gray-800 rounded-xl">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold text-white">Inscriptions</h2>
              <p className="text-sm text-gray-400">
                Autorise la création de nouveaux comptes sur /auth/register
              </p>
            </div>
            <div className="flex items-center">
              <button
                onClick={() => toggleRegistration(!registration)}
                disabled={saving === 'registration'}
                aria-label="Basculer les inscriptions"
                className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                  registration ? 'bg-emerald-500' : 'bg-gray-700'
                } ${saving === 'registration' ? 'opacity-50' : ''}`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    registration ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
              <span className={`ml-2 text-xs ${registration ? 'text-emerald-400' : 'text-gray-500'}`}>
                {registration ? 'Ouvertes' : 'Fermées'}
              </span>
            </div>
          </div>
        </div>

        <div className="p-4 bg-gray-900 border border-gray-800 rounded-xl">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-semibold text-white">AutoPilot</h2>
              <p className="text-sm text-gray-400">
                Portfolio PAPER auto — ouvre des positions sur les signaux ≥70% qui touchent leur entry (risque 1%/trade, cap 10% expo, kill switch −50%)
              </p>
            </div>
            <div className="flex items-center">
              <button
                onClick={() => toggleAutoTrader(!autoTrader)}
                disabled={saving === 'auto-trader'}
                aria-label="Basculer l'AutoPilot"
                className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                  autoTrader ? 'bg-emerald-500' : 'bg-gray-700'
                } ${saving === 'auto-trader' ? 'opacity-50' : ''}`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                    autoTrader ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
              <span className={`ml-2 text-xs ${autoTrader ? 'text-emerald-400' : 'text-gray-500'}`}>
                {autoTrader ? 'Actif' : 'Inactif'}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-gray-800 overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-gray-900 text-gray-400 text-xs uppercase">
            <tr>
              <th className="px-4 py-3 text-left">Cron</th>
              <th className="px-4 py-3 text-left">Description</th>
              <th className="px-4 py-3 text-left">État</th>
              <th className="px-4 py-3 text-left">Dernier run</th>
              <th className="px-4 py-3 text-left">Dernière erreur</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800">
            {crons.map(cron => (
              <tr key={cron.name} className="hover:bg-gray-900/50 transition-colors">
                <td className="px-4 py-3 font-mono text-xs text-gray-300">{cron.name}</td>
                <td className="px-4 py-3 text-gray-400">{cron.description}</td>
                <td className="px-4 py-3">
                  <button
                    onClick={() => toggleCron(cron.name, !cron.enabled)}
                    disabled={saving === cron.name}
                    className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                      cron.enabled ? 'bg-emerald-500' : 'bg-gray-700'
                    } ${saving === cron.name ? 'opacity-50' : ''}`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                        cron.enabled ? 'translate-x-6' : 'translate-x-1'
                      }`}
                    />
                  </button>
                  <span className={`ml-2 text-xs ${cron.enabled ? 'text-emerald-400' : 'text-gray-500'}`}>
                    {cron.enabled ? 'Activé' : 'Désactivé'}
                  </span>
                </td>
                <td className="px-4 py-3 text-gray-400 text-xs">
                  {cron.lastRun ? new Date(cron.lastRun).toLocaleString('fr-FR') : '—'}
                </td>
                <td className="px-4 py-3 text-red-400 text-xs">
                  {cron.lastError ?? '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
    </>
  );
}
