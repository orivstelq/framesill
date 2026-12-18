import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { openWorkspace } from './lib/workspace.js';
import { MediaError } from './lib/timeline.js';

const port = Number(process.env.FRAMESILL_PORT ?? 8082);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('FRAMESILL_PORT must be an integer from 1024 to 65535.');
const hostname = '127.0.0.1:' + port;
const origin = 'http://' + hostname;
const workspace = await openWorkspace(process.env.FRAMESILL_WORKSPACE ?? '.framesill');
const staticPaths = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
const pages = new Map();
try {
  for (const [route, [file, mime]] of staticPaths) {
    pages.set(route, { body: await readFile(new URL('./public/' + file, import.meta.url)), mime });
  }
} catch (error) {
  await workspace.close();
  throw error;
}

function json(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

async function readEdit(request) {
  const chunks = [];
  let seen = 0;
  for await (const chunk of request) {
    seen += chunk.length;
    if (seen > 256 * 1024) throw new MediaError('Edit request exceeds its byte limit.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new MediaError('Expected a valid JSON edit decision.'); }
}

async function sendFile(request, response, item) {
  const { fd } = item;
  let streaming = false;
  try {
    const stat = await fd.stat();
    if (!stat.isFile()) throw new MediaError('Requested output is missing.');
    const size = stat.size;
    const headers = { 'Content-Type': item.mime, 'Accept-Ranges': 'bytes' };
    if (item.download) headers['Content-Disposition'] = 'attachment; filename="' + item.download + '"';
    if (item.revision) headers['X-Framesill-Export-Revision'] = String(item.revision);
    let start = 0;
    let end = size - 1;
    let partial = false;
    if (request.headers.range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range);
      if (!match || Number(match[1]) >= size || (match[2] && Number(match[2]) < Number(match[1]))) {
        response.writeHead(416, { 'Content-Range': 'bytes */' + size }).end();
        return;
      }
      start = Number(match[1]);
      if (match[2]) end = Math.min(Number(match[2]), end);
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
      partial = true;
    }
    headers['Content-Length'] = end - start + 1;
    response.writeHead(partial ? 206 : 200, headers);
    if (request.method === 'HEAD' || size === 0) {
      response.end();
      return;
    }
    const body = fd.createReadStream({ start, end, autoClose: true });
    streaming = true;
    body.once('error', () => response.destroy());
    response.once('close', () => body.destroy());
    body.pipe(response);
  } finally {
    if (!streaming) await fd.close();
  }
}

async function route(request, response) {
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  if (request.headers.host !== hostname) return json(response, 421, { error: 'Open ' + origin + ' in this browser.' });
  const path = request.url?.split('?')[0];
  if (request.method === 'GET' || request.method === 'HEAD') {
    const page = pages.get(path);
    if (page) {
      response.writeHead(200, { 'Content-Type': page.mime, 'Content-Length': page.body.length });
      return response.end(request.method === 'HEAD' ? undefined : page.body);
    }
    if (path === '/api/workspace') return json(response, 200, workspace.view());
    const edl = /^\/api\/edl\/(0|[1-9]\d{0,14})$/.exec(path);
    if (edl) return json(response, 200, workspace.exportEDL(Number(edl[1])));
    const file = await workspace.openMedia(path ?? '');
    if (file) return sendFile(request, response, file);
  }
  if (request.method === 'POST') {
    if (request.headers.origin !== origin || request.headers['x-framesill-request'] !== 'local') {
      return json(response, 403, { error: 'Submit changes from the local Framesill editor.' });
    }
    if (path === '/api/assets') {
      let name;
      try { name = decodeURIComponent(request.headers['x-media-name'] ?? ''); }
      catch { throw new MediaError('Invalid media filename encoding.'); }
      return json(response, 201, await workspace.importAsset(request, name, request.headers['content-length']));
    }
    const unlink = /^\/api\/assets\/(source-[1-6])\/unlink$/.exec(path);
    if (unlink) return json(response, 200, await workspace.unlinkSource(unlink[1]));
    const link = /^\/api\/assets\/(source-[1-6])\/relink$/.exec(path);
    if (link) return json(response, 200, await workspace.relinkSource(link[1], request, request.headers['content-length']));
    if (path === '/api/edit') {
      const { edit, revision } = await readEdit(request);
      return json(response, 200, await workspace.setEdit(edit, revision));
    }
    if (path === '/api/render') return json(response, 200, await workspace.render());
  }
  return json(response, 404, { error: 'Page or file not found.' });
}

const server = createServer({ requestTimeout: 120_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, (request, response) => {
  route(request, response).catch(error => {
    if (response.headersSent) return response.destroy();
    if (error instanceof MediaError) {
      const status = error.details?.kind === 'stale-export' ? 410 : 422;
      return json(response, status, { error: error.message, details: error.details });
    }
    if (error.code === 'ENOENT') return json(response, 404, { error: 'The requested file is missing.' });
    console.error('Framesill workspace operation failed:', error.code ?? error.name);
    return json(response, 500, { error: 'The workspace operation failed. Check local storage and try again.' });
  });
});
server.on('error', async error => {
  console.error('Framesill server:', error.code ?? error.name);
  await workspace.close();
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => console.log('Framesill is available at ' + origin));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(async () => {
    await workspace.close();
  }));
}
