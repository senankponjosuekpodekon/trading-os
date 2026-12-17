/**
 * Badge de provenance : aucune donnée inventée n'est affichée.
 * - source "unavailable" (ou ancienne valeur "mock") => « Indisponible »
 * - source "cache" => « Donnée en cache » (+ âge si fourni)
 * - sinon rien (donnée live).
 */
export function isUnavailableSource(source?: string | null): boolean {
  return source === 'unavailable' || source === 'mock';
}

export function DataSourceBadge({
  source,
  ageSeconds,
}: {
  source?: string | null;
  ageSeconds?: number | null;
}) {
  if (isUnavailableSource(source)) {
    return (
      <span className="ml-1.5 text-[10px] text-amber-400 border border-amber-400/30 rounded px-1">
        Indisponible
      </span>
    );
  }
  if (source === 'cache') {
    const age =
      ageSeconds == null
        ? ''
        : ageSeconds >= 3600
          ? ` (${Math.round(ageSeconds / 3600)} h)`
          : ` (${Math.max(1, Math.round(ageSeconds / 60))} min)`;
    return (
      <span className="ml-1.5 text-[10px] text-sky-400 border border-sky-400/30 rounded px-1">
        Donnée en cache{age}
      </span>
    );
  }
  return null;
}
