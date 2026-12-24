// Prevent Wrangler/esbuild from selecting browser-only shims for iconv-lite.
// Workers runs Node-compatible stream APIs, not a browser runtime.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
let count = 0;

function scanModules(dir) {
  if (!fs.existsSync(dir)) return;
  function scanPackage(packageDir) {
    const manifest = path.join(packageDir, 'package.json');
    if (path.basename(packageDir) === 'iconv-lite' && fs.existsSync(manifest)) {
      const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (pkg.name === 'iconv-lite') {
        assert.equal(pkg.version, '0.6.3', 'Unexpected iconv-lite version; install using the committed lockfile.');
        if (pkg.browser && typeof pkg.browser === 'object') {
          for (const key of ['stream', 'node:stream', './lib/streams', './lib/streams.js', './lib/extend-node', './lib/extend-node.js']) {
            if (pkg.browser[key] === false) delete pkg.browser[key];
          }
          if (!Object.keys(pkg.browser).length) delete pkg.browser;
          fs.writeFileSync(manifest, JSON.stringify(pkg, null, 2) + '\n');
        }
        count++;
      }
    }
    scanModules(path.join(packageDir, 'node_modules'));
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith('@')) {
      for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
        if (sub.isDirectory()) scanPackage(path.join(full, sub.name));
      }
    } else scanPackage(full);
  }
}
scanModules(path.join(root, 'node_modules'));
assert.ok(count, 'iconv-lite is missing; run npm ci first.');

// Verify the actual parser dependency resolution and Unicode decoding.
const { createRequire } = require('node:module');
const bodyParserRequire = createRequire(require.resolve('body-parser/package.json'));
const rawBodyRequire = createRequire(bodyParserRequire.resolve('raw-body/package.json'));
const iconv = rawBodyRequire('iconv-lite');
assert.equal(iconv.decode(Buffer.from('Français — العربية', 'utf8'), 'utf8'), 'Français — العربية');
assert.equal(typeof iconv.decodeStream, 'function');
assert.equal(iconv.supportsStreams, true);
console.log(`[Cloudflare] iconv-lite OK (${count} installed package(s)); Node streams enabled.`);
