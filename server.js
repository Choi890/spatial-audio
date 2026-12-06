// Local static server for the Spatial player. No dependencies.
//   node server.js            -> http://127.0.0.1:5173 (opens the browser)
//   node server.js --no-open  -> just serve
import http from 'node:http';
import { createReadStream, promises as fs } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('./web', import.meta.url)));
const PORT = Number(process.env.PORT) || 5173;
const HOST = '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
};

const server = http.createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(ROOT, path));
    if (file !== ROOT && !file.startsWith(ROOT + sep)) {
      res.writeHead(403).end();
      return;
    }
    const st = await fs.stat(file);
    if (!st.isFile()) throw new Error('not a file');
    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
});

function openBrowser(url) {
  if (process.argv.includes('--no-open')) return;
  const cmd = process.platform === 'win32' ? `start "" "${url}"`
    : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd);
}

// Is a Spatial server already answering on this port?
async function isSpatial(port) {
  try {
    const r = await fetch(`http://${HOST}:${port}/profiles/manifest.json`, { signal: AbortSignal.timeout(1500) });
    return r.ok && typeof (await r.json()).yaws !== 'undefined';
  } catch {
    return false;
  }
}

function listen(port, triesLeft) {
  const onListening = () => {
    server.off('error', onError);
    const url = `http://${HOST}:${port}/`;
    console.log(`Spatial  →  ${url}   (Ctrl+C to stop)`);
    openBrowser(url);
  };
  const onError = async (err) => {
    server.off('listening', onListening);
    if (err.code !== 'EADDRINUSE') throw err;
    if (await isSpatial(port)) {
      // started twice (e.g. start.bat double-clicked again): reuse the running one
      const url = `http://${HOST}:${port}/`;
      console.log(`Spatial is already running  →  ${url}`);
      openBrowser(url);
      setTimeout(() => process.exit(0), 300);
    } else if (triesLeft > 0) {
      console.log(`port ${port} is busy, trying ${port + 1}`);
      listen(port + 1, triesLeft - 1);
    } else {
      throw err;
    }
  };
  server.once('error', onError);
  server.once('listening', onListening);
  server.listen(port, HOST);
}

listen(PORT, 10);
