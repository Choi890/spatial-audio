// Local static server for the Spatial player. No dependencies.
//   node server.js            -> http://127.0.0.1:5173 (opens the browser)
//   node server.js --no-open  -> just serve
import http from 'node:http';
import { createReadStream, readFileSync, promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { capabilities, cleanAll, handle as handleMedia } from './media.js';

const ROOT = resolve(fileURLToPath(new URL('./web', import.meta.url)));
const PORT = Number(process.env.PORT) || 5173;
const HOST = '127.0.0.1';
// which code this server runs: a server started later with other code takes over
const VERSION = createHash('sha1').update(['server.js', 'media.js']
  .map((f) => readFileSync(fileURLToPath(new URL(`./${f}`, import.meta.url)))).join('\0')).digest('hex').slice(0, 12);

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
  '.vtt': 'text/vtt; charset=utf-8',
};

const server = http.createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path === '/api/instance') {
      if (req.method === 'POST' && req.headers['x-spatial-takeover']) {
        // a newer server wants this port (only ever from this computer: we listen on 127.0.0.1)
        res.writeHead(200).end('bye');
        console.log('a newer Spatial server takes over - closing');
        server.close();
        setTimeout(() => process.exit(0), 200);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ version: VERSION, pid: process.pid }));
      return;
    }
    if (await handleMedia(req, res, path)) return;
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

// The spatial profiles are stored with Git LFS. A copy made without LFS
// (git without git-lfs, or some ZIP downloads) holds small text pointers
// instead of the WAV files: say so plainly instead of failing in the page.
async function checkProfiles() {
  const names = [];
  for (const sub of ['profiles', join('profiles', 'cinema')]) {
    try {
      names.push(...(await fs.readdir(join(ROOT, sub))).filter((n) => n.endsWith('.wav')).map((n) => join(sub, n)));
    } catch { /* reported by the page */ }
  }
  const pointers = [];
  for (const n of names) {
    const fh = await fs.open(join(ROOT, n), 'r');
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(64), 0, 64, 0);
    await fh.close();
    if (buffer.subarray(0, bytesRead).toString('latin1').startsWith('version https://git-lfs')) pointers.push(n);
  }
  if (!names.length || pointers.length) {
    console.warn([
      '',
      '  ! 공간 프로필(web/profiles/*.wav)이 없습니다. Git LFS로 저장된 파일이라 따로 받아야 합니다.',
      '    1) https://git-lfs.com 에서 Git LFS 설치',
      '    2) 이 폴더에서:  git lfs install  그리고  git lfs pull',
      '    (또는 Python이 있다면:  npm run build:profile  으로 직접 만들 수 있습니다)',
      '',
    ].join('\n'));
  }
}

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

// The process listening on 127.0.0.1:port (a Spatial server, checked above).
async function stopOld(port) {
  const sh = (cmd) => new Promise((r) => exec(cmd, (e, out) => r(e ? '' : out)));
  let pid = 0;
  if (process.platform === 'win32') {
    const line = (await sh('netstat -ano -p tcp')).split('\n')
      .find((l) => l.includes(`${HOST}:${port} `) && /LISTENING/.test(l));
    pid = line ? Number(line.trim().split(/\s+/).pop()) : 0;
  } else {
    pid = Number((await sh(`lsof -ti tcp:${port} -sTCP:LISTEN`)).trim().split('\n')[0]) || 0;
  }
  if (pid && pid !== process.pid) { try { process.kill(pid); } catch { /* gone already */ } }
}

function listen(port, triesLeft) {
  const onListening = () => {
    server.off('error', onError);
    const url = `http://${HOST}:${port}/`;
    console.log(`Spatial  →  ${url}   (Ctrl+C to stop)`);
    capabilities().then((c) => console.log(c.ffmpeg
      ? `FFmpeg ${c.version}  (${c.path})  ·  인코더: ${c.encoders.join(', ') || '없음'}`
      : 'FFmpeg를 찾지 못했습니다: 브라우저가 직접 여는 영상만 재생합니다. 설치(예: winget install Gyan.FFmpeg)하면 바로 찾습니다.'));
    openBrowser(url);
  };
  const onError = async (err) => {
    server.off('listening', onListening);
    if (err.code !== 'EADDRINUSE') throw err;
    if (await isSpatial(port)) {
      // started twice (e.g. start.bat double-clicked again): reuse the running
      // one if it runs this code, else replace it (an update must take effect)
      const url = `http://${HOST}:${port}/`;
      const other = await fetch(`${url}api/instance`, { signal: AbortSignal.timeout(1500) })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (other && other.version === VERSION) {
        console.log(`Spatial is already running  →  ${url}`);
        openBrowser(url);
        setTimeout(() => process.exit(0), 300);
        return;
      }
      console.log('an older Spatial server is running on this port - replacing it');
      if (other) {
        await fetch(`${url}api/instance`, { method: 'POST', headers: { 'X-Spatial-Takeover': VERSION } }).catch(() => {});
      } else {
        await stopOld(port);                     // from before this handover existed
      }
      await new Promise((r) => setTimeout(r, 600));
      listen(port, triesLeft - 1);            // counts down: never loops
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

cleanAll().then(checkProfiles).finally(() => listen(PORT, 10));
