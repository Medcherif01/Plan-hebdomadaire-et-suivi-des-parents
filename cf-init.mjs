// Marque l'exécution dans Cloudflare Workers avant le chargement du serveur Express (api/index.js)
globalThis.__IS_CLOUDFLARE_WORKER__ = true;
if (typeof process !== 'undefined' && process && process.env) {
  process.env.CLOUDFLARE_WORKER = '1';
}
