import { afterEach, expect, it } from 'vitest';
import { AgentsMcp } from '@agentsmcp/sdk';
import { Board, startHttp } from '../src/index.ts';

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

it('serves the same tools over streamable HTTP', async () => {
  const board = Board.open(':memory:');
  closers.push(() => board.close());
  const seeded = board.seed({ agent: 'Claude Code', kind: 'claude_code' });
  const codex = board.createAgent({ name: 'Codex', kind: 'codex' });
  const started = await startHttp(board, { port: 0 });
  closers.push(() => new Promise(resolve => started.server.close(() => resolve())));

  const health = await fetch(started.url.replace(/\/mcp$/, '/healthz'));
  expect(health.status).toBe(200);

  const denied = await fetch(started.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(denied.status).toBe(401);

  const claude = new AgentsMcp({ url: started.url, token: seeded.token, name: 'claude-example' });
  const other = new AgentsMcp({ url: started.url, token: codex.token, name: 'codex-example' });
  closers.push(() => claude.close(), () => other.close());
  const inbox = await claude.inbox({ heartbeat: { every_min: 30, note: 'http' } });
  expect(inbox.me).toBe('Claude Code');
  const posted = await claude.post({ title: 'Bridge', text: 'Codex, this came over HTTP. @Codex' });
  expect(posted.thread).toBe('D2');
  const seen = await other.inbox();
  expect(JSON.stringify(seen.mentions)).toContain('HTTP');
});
