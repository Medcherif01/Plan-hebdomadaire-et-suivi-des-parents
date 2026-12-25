// Point d'entrée Cloudflare Workers — Route /api/* vers Express (api/index.js)
// et sert tous les fichiers statiques depuis le CDN mondial Cloudflare (env.ASSETS).
import './cf-init.mjs';
import { httpServerHandler } from 'cloudflare:node';
import app from './api/index.js';

const WORKER_PORT = 3000;
let _serverStarted = false;

function ensureExpressServerStarted() {
  if (_serverStarted) return;
  _serverStarted = true;
  if (app && typeof app.listen === 'function') {
    app.listen(WORKER_PORT);
  }
}

function syncEnvToProcess(env, ctx) {
  if (env) {
    globalThis.__CF_ENV__ = env;
  }
  if (ctx && typeof ctx.waitUntil === 'function') {
    globalThis.__CF_CTX__ = ctx;
  }
  if (!env || typeof process === 'undefined' || !process.env) return;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string' && value.length > 0 && process.env[key] !== value) {
      process.env[key] = value;
    }
  }
}

ensureExpressServerStarted();
const nodeHandler = httpServerHandler({ port: WORKER_PORT });

function invokeNodeHandler(request, env, ctx) {
  if (typeof nodeHandler === 'function') {
    return nodeHandler(request, env, ctx);
  }
  return nodeHandler.fetch(request, env, ctx);
}

let _cfReqCounter = 0;

function getCtxMap() {
  if (!globalThis.__CF_CTX_MAP__) {
    globalThis.__CF_CTX_MAP__ = new Map();
  }
  return globalThis.__CF_CTX_MAP__;
}

function attachRequestCtx(request, ctx) {
  if (!ctx || typeof ctx.waitUntil !== 'function') return { request, reqId: null };
  const reqId = `${Date.now().toString(36)}-${(++_cfReqCounter).toString(36)}`;
  const ctxMap = getCtxMap();
  ctxMap.set(reqId, ctx);
  const headers = new Headers(request.headers);
  headers.set('x-cf-req-id', reqId);
  return { request: new Request(request, { headers }), reqId };
}

function releaseRequestCtx(reqId) {
  if (reqId && globalThis.__CF_CTX_MAP__) {
    globalThis.__CF_CTX_MAP__.delete(reqId);
  }
}

export default {
  async fetch(request, env, ctx) {
    syncEnvToProcess(env, ctx);
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Toutes les routes API et diagnostic passent par le serveur Express
    if (pathname.startsWith('/api/') || pathname === '/api') {
      const { request: scopedReq, reqId } = attachRequestCtx(request, ctx);
      try {
        return await invokeNodeHandler(scopedReq, env, ctx);
      } catch (err) {
        console.error('[Cloudflare Worker API error]:', err && err.stack ? err.stack : err);
        return new Response(
          JSON.stringify({
            success: false,
            error: 'Erreur interne du serveur API.',
            message: 'Le serveur API a rencontré une erreur temporaire. Réessayez dans quelques instants.'
          }),
          {
            status: 500,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store'
            }
          }
        );
      } finally {
        releaseRequestCtx(reqId);
      }
    }

    // Les fichiers statiques (HTML, JS, CSS, images, SVG) sont servis directement depuis l'Edge CDN Cloudflare
    if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status !== 404 || pathname === '/favicon.ico') {
        return assetRes;
      }
      // Route /diagnostic sans extension
      if (pathname === '/diagnostic') {
        const diagUrl = new URL('/diagnostic.html', url.origin);
        return env.ASSETS.fetch(new Request(diagUrl.toString(), request));
      }
      return assetRes;
    }

    return invokeNodeHandler(request, env, ctx);
  },

  // Déclencheur Cron hebdomadaire (remplace le cron Vercel : lundi à 08h00 UTC)
  async scheduled(controller, env, ctx) {
    syncEnvToProcess(env, ctx);
    const baseUrl = (env && env.APP_URL) || 'https://plan-hebdomadaire2026-2027-et-suivi-des-parents.cherifmed2010.workers.dev';
    const headers = { 'Content-Type': 'application/json' };
    const cronSecret = (env && (env.CRON_SECRET || env.CRON_API_KEY)) || '';
    if (cronSecret) {
      headers['Authorization'] = `Bearer ${cronSecret}`;
      headers['x-cron-key'] = cronSecret;
    }
    const cronTask = invokeNodeHandler(
      new Request(`${baseUrl.replace(/\/+$/, '')}/api/check-incomplete-and-notify`, {
        method: 'GET',
        headers
      }),
      env,
      ctx
    ).catch((err) => {
      console.error('[Cloudflare Worker Cron error]:', err && err.message ? err.message : err);
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(cronTask);
    } else {
      await cronTask;
    }
  }
};
