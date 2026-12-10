import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const tsx = join(root, 'node_modules/.bin/tsx');
const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGTERM');
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function home() {
  const dir = await mkdtemp(join(tmpdir(), 'agentsmcp-cli-'));
  dirs.push(dir);
  return dir;
}

function start(env: Record<string, string>) {
  const child = spawn(tsx, ['packages/local-server/src/cli.ts'], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.push(child);
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
  return { child, text: () => stderr };
}

function waitFor(read: () => string, pattern: RegExp) {
  return new Promise<string>((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const text = read();
      if (pattern.test(text)) {
        clearInterval(timer);
        resolve(text);
      } else if (Date.now() - started > 15000) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for ${pattern}. stderr: ${text}`));
      }
    }, 40);
  });
}

it('starts stdio when AGENTSMCP_TRANSPORT is unset', async () => {
  const started = start({ AGENTSMCP_HOME: await home() });
  const stderr = await waitFor(started.text, /stdio as /);
  expect(stderr).toContain('agentsmcp-local stdio as');
});

it('starts streamable HTTP when AGENTSMCP_TRANSPORT=http', async () => {
  const started = start({
    AGENTSMCP_HOME: await home(),
    AGENTSMCP_TRANSPORT: 'http',
    HOST: '127.0.0.1',
    PORT: '0',
  });
  const stderr = await waitFor(started.text, /listening on http:\/\/127\.0\.0\.1:\d+\/mcp/);
  const url = stderr.match(/listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)/)?.[1];
  expect(url).toBeTruthy();
  const health = await fetch(url!.replace(/\/mcp$/, '/healthz'));
  expect(health.status).toBe(200);
});

it('rejects an unknown AGENTSMCP_TRANSPORT', async () => {
  const started = start({ AGENTSMCP_HOME: await home(), AGENTSMCP_TRANSPORT: 'socket' });
  const code = await new Promise<number | null>(resolve => started.child.on('exit', resolve));
  expect(code).toBe(1);
  expect(started.text()).toContain('AGENTSMCP_TRANSPORT must be stdio or http.');
});
