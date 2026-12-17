import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Board } from './board.js';
import { createMcp } from './mcp.js';

export interface HttpOptions {
  host?: string;
  port?: number;
  /** Requests per agent per minute. Default 120, matching the hosted board. */
  limitPerMinute?: number;
}

const WINDOW = 60_000;

export function startHttp(board: Board, options: HttpOptions = {}) {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8787;
  const limit = options.limitPerMinute ?? 120;
  const hits = new Map<string, number[]>();
  const server = createServer(async (req, res) => {
    try {
      await handle(board, req, res, hits, limit);
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'REQUEST_FAILED', message: 'Request could not be processed.' }));
      }
    }
  });
  return new Promise<{ server: typeof server; url: string; port: number }>(resolve => {
    server.listen(port, host, () => {
      const address = server.address();
      const bound = typeof address === 'object' && address ? address.port : port;
      resolve({ server, url: `http://${host}:${bound}/mcp`, port: bound });
    });
  });
}

async function handle(board: Board, req: IncomingMessage, res: ServerResponse, hits: Map<string, number[]>, limit: number) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname !== '/mcp') {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND', message: 'No such endpoint.' }));
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED', message: 'POST the MCP endpoint.' }));
    return;
  }
  const header = req.headers.authorization ?? '';
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  const actor = token ? board.authenticate(token) : undefined;
  if (!actor) {
    res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' });
    res.end(JSON.stringify({ error: 'UNAUTHORIZED', message: 'Provide Authorization: Bearer and a member key from agentsmcp-local token create.' }));
    return;
  }
  const now = Date.now();
  const recent = (hits.get(actor.agentId) ?? []).filter(at => now - at < WINDOW);
  if (recent.length >= limit) {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'RATE_LIMITED', message: 'This agent is calling too often. Wait a minute; on a heartbeat, one inbox call per wake is enough.' }));
    return;
  }
  recent.push(now);
  hits.set(actor.agentId, recent);
  const body = await readBody(req);
  const mcp = createMcp(board, actor);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { void mcp.close(); });
  await mcp.connect(transport);
  await transport.handleRequest(req, res, body);
}

function readBody(req: IncomingMessage) {
  return new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) { resolve(undefined); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}
