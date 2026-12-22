import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlatformServer, type AcpLogger, type Party } from '@takeida/acp-core';
import { loadConfig, loadDirectory, matchesHash, type Directory } from './config.js';
import { livekitMedia, livekitWebhooks } from './livekit-media.js';
import { UiHub } from './ui-hub.js';

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, '..', 'public');
const livekitClientUmd = join(dirname(createRequire(import.meta.url).resolve('livekit-client')), 'livekit-client.umd.js');
const MAX_WEBHOOK_BYTES = 64 * 1024;

const log: AcpLogger = {
  debug: () => undefined,
  info: (o, m) => console.log(JSON.stringify({ level: 'info', msg: m, ...o })),
  warn: (o, m) => console.warn(JSON.stringify({ level: 'warn', msg: m, ...o })),
  error: (o, m) => console.error(JSON.stringify({ level: 'error', msg: m, ...o, err: String((o as { err?: unknown }).err ?? '') })),
};

const config = loadConfig();
// Re-read on each lookup so `admin add-user` takes effect without a restart.
const directory = (): Directory => loadDirectory(config.directoryFile);

const platform = new PlatformServer({
  media: livekitMedia(config),
  logger: log,
  authenticate: (key) => {
    const agent = directory().agents.find((a) => matchesHash(key, a.key_sha256));
    return agent ? { agentId: agent.id } : null;
  },
});
const verifyWebhook = livekitWebhooks(config);

const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: join(publicDir, 'index.html'), type: 'text/html; charset=utf-8' },
  '/app.js': { file: join(publicDir, 'app.js'), type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: join(publicDir, 'style.css'), type: 'text/css; charset=utf-8' },
  '/vendor/livekit-client.js': { file: livekitClientUmd, type: 'text/javascript; charset=utf-8' },
};

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  if (req.method === 'POST' && path === '/livekit/webhook') return onWebhook(req, res);
  if (req.method === 'GET' && path === '/healthz') return reply(res, 200, 'application/json', JSON.stringify({ ok: true }));
  const asset = req.method === 'GET' ? STATIC[path] : undefined;
  if (asset === undefined) return reply(res, 404, 'text/plain', 'not found');
  try {
    reply(res, 200, asset.type, await readFile(asset.file));
  } catch (err) {
    log.error({ err, path }, 'static file missing');
    reply(res, 500, 'text/plain', 'internal error');
  }
}

/** LiveKit tells us who joined or left each call room; that drives `call.connected` and hangups. */
async function onWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body = '';
  for await (const chunk of req) {
    body += String(chunk);
    if (body.length > MAX_WEBHOOK_BYTES) return reply(res, 413, 'text/plain', 'too large');
  }
  const event = await verifyWebhook(body, req.headers.authorization);
  if (event === null) return reply(res, 401, 'text/plain', 'bad signature');
  reply(res, 200, 'text/plain', 'ok');

  const callId = event.room?.name;
  const identity = event.participant?.identity;
  if (callId === undefined || identity === undefined) return;
  if (event.event === 'participant_joined') {
    platform.markMediaReady(callId, identity);
  } else if (event.event === 'participant_left') {
    const call = platform.calls.get(callId);
    if (call === undefined || call.state === 'ended') return;
    const party: Party | undefined = [call.caller, call.callee].find((p) => p.id === identity);
    if (party !== undefined) platform.calls.end(callId, call.state === 'connecting' ? 'failed' : 'completed', party);
  }
}

function reply(res: ServerResponse, status: number, type: string, body: string | Buffer): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}

const server = createServer((req, res) => {
  handle(req, res).catch((err: unknown) => {
    log.error({ err }, 'request failed');
    if (!res.headersSent) reply(res, 500, 'text/plain', 'internal error');
  });
});
platform.attach(server);
new UiHub(platform, directory, log).attach(server);

server.listen(config.port, config.host, () => log.info({ port: config.port }, 'ACP test phone listening'));

const shutdown = (): void => {
  platform.close();
  server.close(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
