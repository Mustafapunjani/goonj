/*
 * Local test server: `npm run dev`, then open http://localhost:3000
 * Runs the same API as Vercel, but keeps parties in memory and saves uploads
 * to ./.local-media, so you can try everything without any Vercel setup.
 * Phones on the same WiFi can join at http://<your-computer-ip>:3000
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

process.env.GOONJ_LOCAL = '1';
const { handle } = await import('./api/index.js');

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const MEDIA = path.join(ROOT, '.local-media');
const PORT = Number(process.env.PORT) || 3000;
fs.mkdirSync(MEDIA, { recursive: true });

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg', '.flac': 'audio/flac', '.webm': 'audio/webm',
};

function sendFile(res, file, req) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404).end('Not found'); return; }
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (range) {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Number(range[2]) : st.size - 1;
      res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${start}-${end}/${st.size}`, 'accept-ranges': 'bytes', 'content-length': end - start + 1 });
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'accept-ranges': 'bytes' });
      fs.createReadStream(file).pipe(res);
    }
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    // Local stand-in for Vercel Blob: the browser PUTs the raw file here.
    if (url.pathname === '/local-upload' && req.method === 'PUT') {
      const ext = (path.extname(url.searchParams.get('name') || '').toLowerCase().match(/^\.[a-z0-9]{1,5}$/) || [''])[0];
      const name = crypto.randomBytes(8).toString('hex') + ext;
      const out = fs.createWriteStream(path.join(MEDIA, name));
      let size = 0;
      req.on('data', (c) => { size += c.length; if (size > 60 * 1024 * 1024) req.destroy(); });
      req.pipe(out);
      out.on('finish', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ url: '/local-media/' + name }));
      });
      return;
    }
    if (url.pathname.startsWith('/local-media/')) return sendFile(res, path.join(MEDIA, path.basename(url.pathname)), req);

    if (url.pathname === '/api') {
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : req;
      const request = new Request(url, { method: req.method, headers: req.headers, body, duplex: 'half' });
      const response = await handle(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }

    let file = path.normalize(path.join(PUBLIC, decodeURIComponent(url.pathname)));
    if (!file.startsWith(PUBLIC)) { res.writeHead(403).end(); return; }
    if (url.pathname.endsWith('/')) file = path.join(file, 'index.html');
    sendFile(res, file, req);
  } catch (e) {
    console.error(e);
    res.writeHead(500).end('Server error');
  }
});

server.listen(PORT, () => console.log(`Goonj (local mode) on http://localhost:${PORT}`));
