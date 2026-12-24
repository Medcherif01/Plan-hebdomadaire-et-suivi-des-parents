// Smoke tests with the same pinned Workers runtime as Wrangler.
// No real database, API keys, users or writes are used.
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));
const { Miniflare, convertV4MiniflareOptions } = wranglerRequire('miniflare');

(async () => {
  const mf = new Miniflare(await convertV4MiniflareOptions({
    cf: false,
    workers: [{
      modules: true,
      scriptPath: path.resolve(__dirname, '../.wrangler/check/worker.js'),
      compatibilityDate: '2026-08-04',
      compatibilityFlags: ['nodejs_compat'],
      bindings: { MONGO_URL: '', GEMINI_API_KEY: '' }
    }]
  }));
  try {
    const health = await mf.dispatchFetch('http://localhost/api/health');
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');
    console.log('OK: Worker startup and GET /api/health');

    const post = await mf.dispatchFetch('http://localhost/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'École العربية' })
    });
    assert.equal(post.status, 400);
    assert.match((await post.json()).message, /mot de passe requis/);
    console.log('OK: Express JSON body parser (French and Arabic)');

    const missing = await mf.dispatchFetch('http://localhost/api/unknown-smoke-test');
    assert.equal(missing.status, 404);
    console.log('OK: Unknown API route returns 404');
  } finally {
    await mf.dispose();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
