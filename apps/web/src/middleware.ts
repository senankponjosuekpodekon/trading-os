import { NextRequest, NextResponse } from 'next/server';

// Content-Security-Policy appliquée en middleware.
//
// NB : une CSP stricte basée sur nonce (script-src 'nonce-xxx' 'strict-dynamic')
// a été testée puis écartée — Next.js 14 (App Router) n'injecte pas le nonce sur
// les pages statiquement pré-rendues (la majorité des routes de cette app), et
// des bugs connus/non résolus dans Next.js font que certains chunks de script ne
// reçoivent pas non plus le nonce même sur les pages dynamiques
// (cf. vercel/next.js#93903, #66871). Une CSP nonce mal appliquée aurait bloqué
// le rendu de l'app. On garde donc `'unsafe-inline'` sur script-src : la
// protection réelle contre le XSS ici vient de l'échappement automatique de
// React (aucun `dangerouslySetInnerHTML` dans le code, vérifié) — cette CSP
// sert de défense en profondeur complémentaire (bloque le chargement de scripts
// externes non listés, le clickjacking, l'exfiltration vers des origines non
// whitelistées, l'injection d'<object>/<embed>).
// Routes publiques (le reste exige une session quand AUTH_GUARD_ENABLED=1).
const PUBLIC_PREFIXES = ['/auth', '/maintenance', '/_next', '/api', '/favicon', '/manifest', '/sw.js', '/icons'];

function isPublic(pathname: string): boolean {
  return pathname === '/' || PUBLIC_PREFIXES.some((p) => pathname.startsWith(p));
}

export function middleware(request: NextRequest) {
  // Garde de routes côté serveur (défense en profondeur, OPT-IN) : sans cookie de
  // session on redirige avant même de servir la page. Désactivé par défaut car il
  // suppose que les cookies httpOnly de l'API sont visibles sur l'origine du web
  // (même domaine) — à activer après vérification.
  if (process.env.AUTH_GUARD_ENABLED === '1' && !isPublic(request.nextUrl.pathname)) {
    const hasSession =
      request.cookies.has('access_token') || request.cookies.has('refresh_token');
    if (!hasSession) {
      const url = request.nextUrl.clone();
      url.pathname = '/auth/login';
      url.search = '';
      return NextResponse.redirect(url);
    }
  }

  // Origines externes auxquelles le navigateur a besoin de se connecter
  // (fetch/XHR/WebSocket) — dérivées des mêmes variables d'env que le reste de l'app.

  const connectSrc = [
    "'self'",
    process.env.NEXT_PUBLIC_API_URL,
    process.env.NEXT_PUBLIC_ENGINE_URL,
    process.env.NEXT_PUBLIC_WS_URL,
    process.env.NEXT_PUBLIC_ENGINE_WS_URL,
    'https://api.binance.com',
    'https://*.sentry.io',
    'https://*.ingest.sentry.io',
    'https://*.ingest.us.sentry.io',
  ]
    .filter(Boolean)
    .join(' ');

  const cspHeader = `
    default-src 'self';
    script-src 'self' 'unsafe-inline';
    style-src 'self' 'unsafe-inline';
    img-src 'self' data: blob:;
    font-src 'self' data:;
    connect-src ${connectSrc};
    frame-src 'self';
    worker-src 'self';
    object-src 'none';
    base-uri 'self';
    form-action 'self';
    frame-ancestors 'none';
  `;
  const contentSecurityPolicyHeaderValue = cspHeader.replace(/\s{2,}/g, ' ').trim();

  const response = NextResponse.next();
  response.headers.set('Content-Security-Policy', contentSecurityPolicyHeaderValue);

  return response;
}

export const config = {
  matcher: [
    // Exclut les assets statiques et les routes API internes (JSON, pas de HTML à protéger)
    '/((?!_next/static|_next/image|favicon\\.ico|manifest\\.json|sw\\.js|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
