/**
 * Les URLs affichées viennent de sources externes (news, RSS, reddit, DEX…).
 * React 18 ne bloque pas `javascript:` dans href et la CSP autorise
 * 'unsafe-inline' : on n'accepte que http(s).
 */
export function safeHref(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}
