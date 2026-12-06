import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export interface LlmConfig {
  ollamaEnabled: boolean;
  openaiEnabled: boolean;
  preferred: 'ollama' | 'openai';
}

export interface PollingConfig {
  scanPollingEnabled: boolean;
  scanPollingInterval: number;
}

const LLM_CONFIG_KEY = 'llm_config';
const POLLING_CONFIG_KEY = 'polling_config';

const DEFAULT_LLM_CONFIG: LlmConfig = {
  ollamaEnabled: true,
  openaiEnabled: true,
  preferred: 'ollama',
};

const DEFAULT_POLLING_CONFIG: PollingConfig = {
  scanPollingEnabled: true,
  scanPollingInterval: 5_000,
};

@Injectable()
export class SystemSettingsService {
  constructor(private prisma: PrismaService) {}

  async getLlmConfig(): Promise<LlmConfig> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: LLM_CONFIG_KEY } });
    if (!row) return DEFAULT_LLM_CONFIG;
    return { ...DEFAULT_LLM_CONFIG, ...(row.value as Partial<LlmConfig>) };
  }

  async setLlmConfig(patch: Partial<LlmConfig>, updatedBy: string): Promise<LlmConfig> {
    const current = await this.getLlmConfig();
    const next: LlmConfig = { ...current, ...patch };

    await this.prisma.systemSetting.upsert({
      where: { key: LLM_CONFIG_KEY },
      create: { key: LLM_CONFIG_KEY, value: next as any, updatedBy },
      update: { value: next as any, updatedBy },
    });

    return next;
  }

  /**
   * Kill-switch execution live — persisté en DB, fail-closed sur erreur.
   * Toute valeur truthy de `disabled` bloque tout nouvel ordre automatique.
   */
  async getKillSwitch(): Promise<{ disabled: boolean; reason?: string }> {
    try {
      const row = await this.prisma.systemSetting.findUnique({ where: { key: 'execution_kill_switch' } });
      if (!row) return { disabled: false };
      const value = (row.value ?? {}) as { disabled?: boolean; reason?: string };
      return { disabled: value.disabled === true, reason: value.reason };
    } catch {
      // Fail-closed : impossible de prouver que le trading est autorisé.
      return { disabled: true, reason: 'kill-switch unreadable' };
    }
  }

  async setKillSwitch(disabled: boolean | undefined, updatedBy: string, reason?: string) {
    // Merge jsonb atomique (value || patch) : pas de read-modify-write, donc
    // un PATCH de raison concurrent à un arrêt d'urgence ne peut pas
    // réécrire un état `disabled` périmé. La reprise exige disabled=false explicite.
    const patch: Record<string, unknown> = {};
    if (disabled !== undefined) patch.disabled = disabled;
    if (reason !== undefined) patch.reason = reason;
    if (Object.keys(patch).length === 0) return this.getKillSwitch();
    await this.prisma.$executeRaw`
      INSERT INTO system_settings (key, value, updated_by, updated_at)
      VALUES ('execution_kill_switch', ${JSON.stringify(patch)}::jsonb, ${updatedBy}, NOW())
      ON CONFLICT (key) DO UPDATE
      SET value = system_settings.value || EXCLUDED.value,
          updated_by = EXCLUDED.updated_by,
          updated_at = NOW()`;
    return this.getKillSwitch();
  }

  async getPollingConfig(): Promise<PollingConfig> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: POLLING_CONFIG_KEY } });
    if (!row) return DEFAULT_POLLING_CONFIG;
    return { ...DEFAULT_POLLING_CONFIG, ...(row.value as Partial<PollingConfig>) };
  }

  async setPollingConfig(patch: Partial<PollingConfig>, updatedBy: string): Promise<PollingConfig> {
    const current = await this.getPollingConfig();
    const next: PollingConfig = { ...current, ...patch };

    await this.prisma.systemSetting.upsert({
      where: { key: POLLING_CONFIG_KEY },
      create: { key: POLLING_CONFIG_KEY, value: next as any, updatedBy },
      update: { value: next as any, updatedBy },
    });

    return next;
  }
}
