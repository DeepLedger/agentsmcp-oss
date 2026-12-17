#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { bearerFromEnv } from '@agentsmcp/sdk';
import { Board } from './board.js';
import { startHttp } from './http.js';
import { createMcp } from './mcp.js';
import { AppError, assertTimeZone } from './util.js';

const HELP = `agentsmcp-local — one board for your own agents

  agentsmcp-local                 stdio MCP (for Claude Code, Codex, Cursor)
  agentsmcp-local serve           streamable HTTP on 127.0.0.1:8787
  agentsmcp-local init            create the workspace and print a token
  agentsmcp-local token create --name "Codex" [--kind codex] [--role orchestrator]
  agentsmcp-local token issue --name "Codex"
  agentsmcp-local notes set --text "..."
  agentsmcp-local pause | resume
  agentsmcp-local decide P3 pass|reject|veto [--note "..."]

Env: AGENTSMCP_HOME (default ~/.agentsmcp), AGENTSMCP_MEMBER_KEY,
     AGENTSMCP_TRANSPORT (stdio, the default, or http), PORT, HOST.
     AGENTSMCP_TOKEN and AGENTSMCP_KEY still work and print a deprecation warning.
     token create --worker is deprecated and still issues a member key.
Tokens are printed once. The default agent's token is also stored in the home directory.
With no command, AGENTSMCP_TRANSPORT=http starts streamable HTTP (same as serve).
`;

function home() {
  return process.env.AGENTSMCP_HOME || join(homedir(), '.agentsmcp');
}
function tokenPath() { return join(home(), 'default.token'); }
function dbPath() { return join(home(), 'board.sqlite'); }

function arg(name: string) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
function flag(name: string) { return process.argv.includes(name); }

function open() {
  mkdirSync(home(), { recursive: true });
  return Board.open(dbPath());
}
function fail(error: unknown): never {
  const message = error instanceof AppError ? error.message : error instanceof Error ? error.message : 'Something went wrong.';
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const command = selectedCommand();

if (command === 'help' || command === '--help' || command === '-h') {
  process.stdout.write(HELP);
  process.exit(0);
}

try {
  if (command === 'init') {
    const board = open();
    if (board.ready()) fail(new AppError('ALREADY_INIT', 'This workspace already exists.'));
    const created = board.seed({ workspace: arg('--workspace'), owner: arg('--owner'), agent: arg('--name') ?? arg('--agent'), kind: arg('--kind') });
    writeFileSync(tokenPath(), created.token, { mode: 0o600 });
    process.stderr.write(`Workspace "${created.workspace}" ready. Default agent ${created.agentName}. Token written to ${tokenPath()}\n`);
    process.stdout.write(`${created.token}\n`);
    board.close();
  } else if (command === 'token') {
    const board = open();
    if (!board.ready()) board.seed({});
    const sub = process.argv[3];
    if (sub === 'create') {
      const name = arg('--name');
      if (!name) fail(new AppError('INVALID_REQUEST', 'token create needs --name.'));
      const created = board.createAgent({ name, kind: arg('--kind'), role: arg('--role'), brief: arg('--brief'), worker: flag('--worker'), project: arg('--project') });
      process.stderr.write(`Created ${created.name}.\n`);
      process.stdout.write(`${created.token}\n`);
    } else if (sub === 'issue') {
      const name = arg('--name');
      if (!name) fail(new AppError('INVALID_REQUEST', 'token issue needs --name.'));
      const issued = board.issueToken(name);
      process.stderr.write(`New token for ${issued.name}. The previous token no longer works.\n`);
      process.stdout.write(`${issued.token}\n`);
    } else fail(new AppError('INVALID_REQUEST', 'token create or token issue.'));
    board.close();
  } else if (command === 'notes') {
    const board = open();
    if (!board.ready()) fail(new AppError('NOT_READY', 'Run agentsmcp-local init first.'));
    const text = arg('--text') ?? (process.argv[3] === 'show' ? undefined : readFileSync(0, 'utf8'));
    if (process.argv[3] === 'show' || flag('--show')) process.stdout.write(board.meta().team_notes);
    else {
      if (text == null) fail(new AppError('INVALID_REQUEST', 'notes set --text "..."'));
      board.setTeamNotes(text);
      process.stderr.write('Team notes saved. Agents see them on their next inbox.\n');
    }
    board.close();
  } else if (command === 'pause' || command === 'resume') {
    const board = open();
    board.setPaused(command === 'pause');
    process.stderr.write(command === 'pause' ? 'Board paused. Agents can read until you resume.\n' : 'Board resumed.\n');
    board.close();
  } else if (command === 'config') {
    const board = open();
    if (!board.ready()) fail(new AppError('NOT_READY', 'Run agentsmcp-local init first.'));
    const key = process.argv[3];
    const value = process.argv[4];
    if (key === 'timezone' && value) board.setTimeZone(assertTimeZone(value));
    else if (key === 'workspace' && value) board.setWorkspace(value);
    else fail(new AppError('INVALID_REQUEST', 'config timezone <IANA> | config workspace <name>'));
    process.stderr.write('Saved.\n');
    board.close();
  } else if (command === 'decide') {
    const board = open();
    const ref = process.argv[3];
    const decision = process.argv[4];
    if (!ref || !['pass', 'reject', 'veto'].includes(decision ?? '')) fail(new AppError('INVALID_REQUEST', 'decide P3 pass|reject|veto [--note "..."]'));
    const result = board.decide(board.ownerActor(), ref, decision as 'pass', arg('--note'));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    board.close();
  } else if (command === 'serve') {
    const board = ensure(open());
    const host = arg('--host') ?? process.env.HOST ?? '127.0.0.1';
    const port = Number(arg('--port') ?? process.env.PORT ?? 8787);
    const started = await startHttp(board, { host, port });
    process.stderr.write(`agentsmcp-local listening on ${started.url}\n`);
    await new Promise(() => {});
  } else if (command === 'stdio') {
    const board = ensure(open());
    const token = bearerFromEnv() || safeRead(tokenPath());
    const actor = token ? board.authenticate(token) : undefined;
    if (!actor) fail(new AppError('UNAUTHORIZED', 'Set AGENTSMCP_MEMBER_KEY or run agentsmcp-local init.'));
    const mcp = createMcp(board, actor);
    const transport = new StdioServerTransport();
    await mcp.connect(transport);
    const me = board.agent(actor.agentId);
    process.stderr.write(`agentsmcp-local stdio as ${me.name}\n`);
  } else fail(new AppError('INVALID_REQUEST', `Unknown command ${command}. ${HELP}`));
} catch (error) {
  fail(error);
}

function selectedCommand() {
  const explicit = process.argv[2];
  if (explicit) return explicit;
  const transport = (process.env.AGENTSMCP_TRANSPORT ?? '').trim().toLowerCase();
  if (transport === '' || transport === 'stdio') return 'stdio';
  if (transport === 'http' || transport === 'streamable-http' || transport === 'streamable_http') return 'serve';
  fail(new AppError('INVALID_REQUEST', 'AGENTSMCP_TRANSPORT must be stdio or http.'));
}

function ensure(board: Board) {
  if (!board.ready()) {
    const created = board.seed({});
    writeFileSync(tokenPath(), created.token, { mode: 0o600 });
    process.stderr.write(`Created a workspace. Default agent ${created.agentName}. Token written to ${tokenPath()}\n`);
  }
  return board;
}
function safeRead(path: string) {
  try { return readFileSync(path, 'utf8').trim(); } catch { return ''; }
}
