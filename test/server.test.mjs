import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

import { createStaticServer } from '../server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function rawRequest(port, method, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Static Server Security, GitHub Pages & QNX Target Artifacts', () => {
  it('serves index.html, codelab.html, styles.css, and ESM modules with nosniff & CORS', async () => {
    const server = createStaticServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    try {
      for (const [p, ct] of [
        ['/', 'text/html'],
        ['/codelab.html', 'text/html'],
        ['/styles.css', 'text/css'],
        ['/src/ui/app.mjs', 'text/javascript'],
        ['/src/core/safety-kernel.mjs', 'text/javascript'],
      ]) {
        const res = await rawRequest(port, 'GET', p);
        assert.equal(res.status, 200, `Expected 200 for ${p}`);
        assert.ok(res.headers['content-type'].includes(ct), `Bad content-type for ${p}`);
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.equal(res.headers['access-control-allow-origin'], '*');
      }
      const head = await rawRequest(port, 'HEAD', '/index.html');
      assert.equal(head.status, 200);
      assert.equal(head.body, '');
    } finally {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  });

  it('blocks traversal, backslash paths, .git, server.mjs, qnx/, malformed URI, and POST', async () => {
    const server = createStaticServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    try {
      for (const blocked of [
        '/../package.json',
        '/%2e%2e/package.json',
        '/src/%5c..%5cserver.mjs',
        '/src\\core\\blackbox.mjs',
        '/.git/config',
        '/server.mjs',
        '/package.json',
        '/qnx/Makefile',
      ]) {
        const res = await rawRequest(port, 'GET', blocked);
        assert.equal(res.status, 403, `Expected 403 for ${blocked}, got ${res.status}`);
      }
      const badUri = await rawRequest(port, 'GET', '/src/%E0%A4%A');
      assert.equal(badUri.status, 400);

      const postRes = await rawRequest(port, 'POST', '/');
      assert.equal(postRes.status, 405);

      const missing = await rawRequest(port, 'GET', '/src/does-not-exist.mjs');
      assert.equal(missing.status, 404);
    } finally {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  });

  it('uses strictly relative ./ asset paths and zero external CDNs for GitHub Pages subpath hosting', () => {
    assert.equal(fs.existsSync(path.join(ROOT, '.nojekyll')), true);
    for (const file of ['index.html', 'codelab.html']) {
      const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
      const abs = [...html.matchAll(/(?:href|src)=["']\/(?!\/)[^"']*["']/gi)];
      assert.equal(abs.length, 0, `Found root-absolute asset link in ${file}`);
      const cdn = [...html.matchAll(/https?:\/\/(?:cdn|unpkg|fonts\.googleapis|cdnjs)/gi)];
      assert.equal(cdn.length, 0, `Found external CDN in ${file}`);
    }
  });

  it('ships complete QNX Neutrino 8.0 C11 target sources, mkifs buildfile, secpol, and Makefile', () => {
    const required = [
      'LICENSE',
      'qnx/Makefile',
      'qnx/common/pulselock_core.h',
      'qnx/common/pulselock_core.c',
      'qnx/resmgr/pulselock_resmgr.c',
      'qnx/tests/test_pulselock_c.c',
      'qnx/ifs/pulselock_qnx8.build',
      'qnx/secpol/pulselock.secpol',
      '.github/workflows/ci-and-pages.yml',
    ];
    for (const rel of required) {
      assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `Missing ${rel}`);
    }
  });
});
