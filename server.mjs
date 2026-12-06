import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT_DIR = path.dirname(__filename);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.md': 'text/markdown; charset=utf-8',
};

const ALLOWED_TOP = new Set(['index.html', 'codelab.html', 'styles.css', 'src']);

function sendErr(res, code, msg) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify({ error: msg }));
}

export function createStaticServer() {
  return http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendErr(res, 405, 'method_not_allowed');
      return;
    }

    const rawUrl = req.url || '/';
    if (rawUrl.includes('\0') || rawUrl.includes('..') || rawUrl.toLowerCase().includes('%2e%2e')) {
      sendErr(res, 403, 'forbidden');
      return;
    }

    const qIdx = rawUrl.indexOf('?');
    const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    let decoded;
    try {
      decoded = decodeURIComponent(rawPath === '/' ? '/index.html' : rawPath);
    } catch {
      sendErr(res, 400, 'malformed_uri');
      return;
    }

    const rel = decoded.replace(/^\/+/, '');
    const topSeg = rel.split('/')[0];
    if (
      !ALLOWED_TOP.has(topSeg) ||
      rel.includes('..') ||
      rel.includes('\\') ||
      decoded.includes('\0') ||
      rel.startsWith('.')
    ) {
      sendErr(res, 403, 'forbidden');
      return;
    }

    const resolved = path.resolve(ROOT_DIR, rel);
    if (resolved !== ROOT_DIR && !resolved.startsWith(ROOT_DIR + path.sep)) {
      sendErr(res, 403, 'forbidden');
      return;
    }

    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      sendErr(res, 404, 'not_found');
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(resolved).pipe(res);
  });
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirect) {
  const port = Number(process.env.PORT || 4180);
  const host = process.env.HOST || '127.0.0.1';
  const server = createStaticServer();
  server.listen(port, host, () => {
    console.log(`\nPulseLock RTOS Workbench running at http://${host}:${port}\n`);
  });
}
