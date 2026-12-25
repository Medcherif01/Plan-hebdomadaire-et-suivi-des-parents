// Diagnostic en lecture seule : aucune URL MongoDB ni clé API n'est affichée.
'use strict';

const DEFAULT_ORIGIN = 'https://plan-hebdomadaire2026-2027-et-suivi-des-parents.cherifmed2010.workers.dev';
const knownErrors = new Set(['missing_env', 'auth_failed', 'dns_error', 'timeout', 'tls_error', 'network_error', 'connect_error']);

async function main() {
  const url = new URL('/api/health?checkDb=1', process.argv[2] || DEFAULT_ORIGIN);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('URL HTTP(S) du Worker attendue, sans identifiants.');
  }
  let response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(30000)
    });
  } catch {
    console.error('Impossible de joindre le Worker. Vérifier son URL et son dernier déploiement.');
    process.exitCode = 1;
    return;
  }
  if (!response.ok) {
    console.error('Le Worker a répondu HTTP ' + response.status + '. Vérifier les logs du dernier déploiement.');
    process.exitCode = 1;
    return;
  }
  let data;
  try {
    data = await response.json();
  } catch {
    console.error('Réponse inattendue : /api/health ne renvoie pas de JSON.');
    process.exitCode = 1;
    return;
  }
  if (!data || data.runtime !== 'cloudflare-workers' ||
      typeof data.mongoConfigured !== 'boolean' || typeof data.mongoConnected !== 'boolean') {
    console.error('Diagnostic incompatible : vérifier l’URL et la version déployée du Worker.');
    process.exitCode = 1;
    return;
  }
  if (!data.mongoConfigured) {
    console.error('MONGO_URL absent ou invalide. Exécuter npm run cloudflare:secret:mongo.');
    process.exitCode = 1;
    return;
  }
  if (!data.mongoConnected) {
    const code = knownErrors.has(data.mongoError) ? data.mongoError : 'connect_error';
    console.error('MongoDB configuré, mais connexion non établie : ' + code);
    console.error('Vérifier les identifiants, le format Atlas, DNS/TLS et les autorisations réseau.');
    process.exitCode = 1;
    return;
  }
  console.log('OK : le Worker Cloudflare est joignable et MongoDB est connecté.');
}

main().catch(() => {
  console.error('Diagnostic interrompu. Vérifier l’URL du Worker et la version de Node.js.');
  process.exitCode = 1;
});
